//! One copy of the data key per BUILD of the app (macOS), so an update never asks for the
//! Keychain password again.
//!
//! A Keychain item carries two lists. The app list names this app by its designated
//! requirement, which every release satisfies. The partition list is stricter: macOS fills it
//! with a team id for code signed through Apple, but with the CODE HASH for a self-signed app
//! like this one (`partitionIdForProcess` in Apple's `securityd/src/clientid.cpp`). "Always
//! Allow" therefore allows one build, and every update asked again. Nothing can add a hash to
//! that list without the login password, so no item can be made to outlive an update.
//!
//! What an app may always do is read an item it created itself. So:
//! - the base item ([`BASE_ACCOUNT`]) stays the reference, written once, never replaced;
//! - each build reads its own copy first (`data-key@<code hash>`), without any prompt;
//! - the copy is made by the NEW build, with the key the running one hands it between
//!   "installed" and "relaunch" ([`super::hand_over`]);
//! - a build nobody handed the key to (a manual install) reads the base item, which asks
//!   once, then keeps its own copy.
//!
//! The protection is unchanged: a copy is readable by the build that made it and nobody else.

use super::{decode_key, KeyStore, KEYCHAIN_ACCOUNT as BASE_ACCOUNT};
use tarmac_e2e::b64;

const COPY_PREFIX: &str = "data-key@";

/// The Keychain items of one service, by account. A trait so the rules below are tested
/// without the real Keychain.
pub(super) trait Items {
    /// `Ok(None)` ONLY when there is no such item. Asks the user when the item belongs to
    /// another build.
    fn read(&self, account: &str) -> Result<Option<String>, String>;
    fn write(&self, account: &str, value: &str) -> Result<(), String>;
    /// Every account of the service. Never asks: names are not protected.
    fn accounts(&self) -> Result<Vec<String>, String>;
    /// Never asks either, whichever build made the item.
    fn delete(&self, account: &str) -> Result<(), String>;
}

/// The data key as build `build` (its code hash) sees it. `None`: the build has no hash
/// (unsigned) — the base item alone is used.
pub(super) struct PerBuildKeys<I> {
    pub items: I,
    pub build: Option<String>,
}

impl<I: Items> PerBuildKeys<I> {
    fn own_account(&self) -> Option<String> {
        self.build.as_ref().map(|hash| format!("{COPY_PREFIX}{hash}"))
    }

    /// Take the key handed over by the build being replaced. Only ever ADDS this build's
    /// copy: one that already holds another key is an error, never overwritten — this is
    /// reachable from a command line.
    pub fn adopt(&self, key: &[u8; 32]) -> Result<(), String> {
        let own = self.own_account().ok_or("this build has no code signature")?;
        match self.items.read(&own)? {
            Some(held) if decode_key(&held).as_ref() == Ok(key) => Ok(()),
            Some(_) => Err("this build already holds a different key".into()),
            None => self.save_copy(&own, key),
        }
    }

    /// Write this build's copy, check it landed, then drop the copies of other builds (no
    /// other build can read them, and the base item remains).
    fn save_copy(&self, own: &str, key: &[u8; 32]) -> Result<(), String> {
        self.items.write(own, &b64::encode(key))?;
        match self.items.read(own)? {
            Some(held) if decode_key(&held).as_ref() == Ok(key) => {}
            _ => return Err("the copy came back altered or missing right after it was saved".into()),
        }
        for stale in self.items.accounts()?.iter().filter(|a| a.starts_with(COPY_PREFIX) && *a != own) {
            if let Err(e) = self.items.delete(stale) {
                eprintln!("[vault] could not delete the keychain copy of an older build ({stale}): {e}");
            }
        }
        Ok(())
    }

    /// Put the base item back when only a copy is left (deleted by hand): a later build that
    /// is not handed the key has nothing else to read.
    fn restore_base(&self, key: &[u8; 32]) -> Result<(), String> {
        if self.items.accounts()?.iter().any(|a| a == BASE_ACCOUNT) {
            return Ok(());
        }
        self.items.write(BASE_ACCOUNT, &b64::encode(key))
    }
}

impl<I: Items> KeyStore for PerBuildKeys<I> {
    fn read(&self) -> Result<Option<[u8; 32]>, String> {
        let own = self.own_account();
        if let Some(own) = &own {
            // An unusable copy is not a lost key: the base item below still has it.
            match self.items.read(own).and_then(|held| held.map(|t| decode_key(&t)).transpose()) {
                Ok(Some(key)) => {
                    if let Err(e) = self.restore_base(&key) {
                        eprintln!("[vault] could not restore the keychain's base remote-access key: {e}");
                    }
                    return Ok(Some(key));
                }
                Ok(None) => {}
                Err(e) => eprintln!("[vault] this build's keychain copy is unusable, reading the base item: {e}"),
            }
        }
        let key = self.items.read(BASE_ACCOUNT)?.map(|t| decode_key(&t)).transpose()?;
        if let (Some(key), Some(own)) = (&key, &own) {
            // Best effort: without its copy this build works, macOS just asks again next time.
            if let Err(e) = self.save_copy(own, key) {
                eprintln!("[vault] could not save this build's keychain copy — macOS will ask again: {e}");
            }
        }
        Ok(key)
    }

    fn write(&self, key: &[u8; 32]) -> Result<(), String> {
        self.items.write(BASE_ACCOUNT, &b64::encode(key))
    }
}

#[cfg(test)]
mod tests {
    use super::super::{open_vault, SecretVault};
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::BTreeMap;
    use std::rc::Rc;

    /// A Keychain with macOS's rule: an item opens silently for the build that made it; any
    /// other build is asked about, and `allow` is the user's answer.
    #[derive(Default)]
    struct FakeKeychain {
        items: RefCell<BTreeMap<String, (String, String)>>,
        allow: Cell<bool>,
        prompts: Cell<u32>,
    }

    struct As {
        build: String,
        keychain: Rc<FakeKeychain>,
    }

    impl Items for As {
        fn read(&self, account: &str) -> Result<Option<String>, String> {
            match self.keychain.items.borrow().get(account) {
                None => Ok(None),
                Some((maker, value)) if *maker == self.build => Ok(Some(value.clone())),
                Some((_, value)) => {
                    self.keychain.prompts.set(self.keychain.prompts.get() + 1);
                    if self.keychain.allow.get() { Ok(Some(value.clone())) } else { Err("denied".into()) }
                }
            }
        }
        fn write(&self, account: &str, value: &str) -> Result<(), String> {
            let mut items = self.keychain.items.borrow_mut();
            if items.get(account).is_some_and(|(maker, _)| *maker != self.build) {
                return Err("another build's item".into());
            }
            items.insert(account.into(), (self.build.clone(), value.into()));
            Ok(())
        }
        fn accounts(&self) -> Result<Vec<String>, String> {
            Ok(self.keychain.items.borrow().keys().cloned().collect())
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            self.keychain.items.borrow_mut().remove(account);
            Ok(())
        }
    }

    fn build(hash: &str, keychain: &Rc<FakeKeychain>) -> PerBuildKeys<As> {
        PerBuildKeys { items: As { build: hash.into(), keychain: keychain.clone() }, build: Some(hash.into()) }
    }

    fn accounts(keychain: &FakeKeychain) -> Vec<String> {
        keychain.items.borrow().keys().cloned().collect()
    }

    /// A keychain where build `v1` made the key, and that key.
    fn installed_by_v1() -> (Rc<FakeKeychain>, [u8; 32]) {
        let keychain = Rc::new(FakeKeychain::default());
        assert!(matches!(open_vault(&build("v1", &keychain), false), SecretVault::Sealed(_)));
        let key = build("v1", &keychain).read().unwrap().expect("a key");
        assert_eq!(keychain.prompts.get(), 0, "the build that made the key is never asked about");
        (keychain, key)
    }

    #[test]
    fn updates_that_hand_the_key_over_never_ask() {
        let (keychain, key) = installed_by_v1();
        for next in ["v2", "v3", "v4"] {
            build(next, &keychain).adopt(&key).unwrap();
            assert_eq!(build(next, &keychain).read().unwrap(), Some(key));
        }
        assert_eq!(keychain.prompts.get(), 0);
        assert_eq!(accounts(&keychain), ["data-key", "data-key@v4"], "older builds' copies are dropped, the base stays");
    }

    #[test]
    fn a_build_installed_by_hand_asks_once_even_on_a_plain_allow() {
        let (keychain, key) = installed_by_v1();
        keychain.allow.set(true);
        assert_eq!(build("v2", &keychain).read().unwrap(), Some(key));
        assert_eq!(keychain.prompts.get(), 1);
        for _ in 0..3 {
            assert_eq!(build("v2", &keychain).read().unwrap(), Some(key));
        }
        assert_eq!(keychain.prompts.get(), 1, "the next launches read this build's own copy");
    }

    #[test]
    fn a_denied_prompt_is_an_error_not_a_missing_key() {
        let (keychain, _) = installed_by_v1();
        assert!(build("v2", &keychain).read().is_err());
        assert!(matches!(open_vault(&build("v2", &keychain), true), SecretVault::Unavailable { lost: false, .. }));
    }

    #[test]
    fn adopting_never_replaces_another_key() {
        let (keychain, key) = installed_by_v1();
        let v2 = build("v2", &keychain);
        v2.adopt(&key).unwrap();
        v2.adopt(&key).unwrap();
        assert!(v2.adopt(&[9; 32]).is_err());
        assert_eq!(v2.read().unwrap(), Some(key));
        let unsigned = PerBuildKeys { items: As { build: "x".into(), keychain: keychain.clone() }, build: None };
        assert!(unsigned.adopt(&key).is_err());
    }

    #[test]
    fn a_deleted_base_item_comes_back_from_the_copy() {
        let (keychain, key) = installed_by_v1();
        keychain.items.borrow_mut().remove(BASE_ACCOUNT);
        assert_eq!(build("v1", &keychain).read().unwrap(), Some(key));
        assert_eq!(accounts(&keychain), ["data-key", "data-key@v1"]);
    }

    #[test]
    fn a_malformed_copy_falls_back_to_the_base_item_and_is_repaired() {
        let (keychain, key) = installed_by_v1();
        let v1 = build("v1", &keychain);
        v1.items.write("data-key@v1", "garbage").unwrap();
        assert_eq!(v1.read().unwrap(), Some(key));
        assert_eq!(v1.items.read("data-key@v1").unwrap(), Some(b64::encode(&key)));
    }

    #[test]
    fn an_unsigned_build_uses_the_base_item_alone() {
        let keychain = Rc::new(FakeKeychain::default());
        let keys = PerBuildKeys { items: As { build: "x".into(), keychain: keychain.clone() }, build: None };
        keys.write(&[3; 32]).unwrap();
        assert_eq!(keys.read().unwrap(), Some([3; 32]));
        assert_eq!(accounts(&keychain), ["data-key"]);
    }
}
