//! Remote-access secrets at rest — this Mac's relay identity (`meta.remote_mac_token`, the
//! token a rotation is moving to, the legacy shared phone token) and every sealed-channel
//! device's master secrets (`remote_device_keys.secret`).
//!
//! They stay in SQLite, ENCRYPTED (ChaCha20-Poly1305) under one 256-bit data key that lives
//! in the system keychain. On macOS that is the login Keychain reached through the NATIVE
//! Security framework (`SecItem*`), so the item's access list names this app: it reads the
//! key by its own code signature, any other process gets a Keychain prompt. That is the
//! point. The database is a plain file that every agent this app runs can read, and the
//! secrets this app already keeps in the Keychain go through `/usr/bin/security`, whose
//! access list lets any process of the user read them back (`tosse/mod.rs`) — copying these
//! secrets there would have protected nothing.
//!
//! One key rather than one Keychain item per secret: a device's keys are written in the same
//! SQLite transaction as the rest of its record, a launch reads the Keychain once, and a
//! build the access list does not know costs one prompt, not sixty-four.
//!
//! ⚠️ macOS ties a Keychain item to one BUILD of a self-signed app, so each build keeps its
//! own copy of the key and the updater hands it to the next one ([`per_build`],
//! [`hand_over`]) — without that, every update asks for the Keychain password again.
//!
//! What it does not cover: the relay tokens a phone connects with (`remote_devices.
//! relay_token`, the revocation queues) stay in clear — one opens a relay socket, never a
//! sealed session. A process that can run code INSIDE this app reads everything, as before.
//!
//! On Linux the key goes to the Secret Service ([`crate::linux_secrets`]), like the other
//! secrets there; elsewhere there is no keychain yet and secrets stay as written
//! ([`SecretVault::Plain`]).

#[cfg(any(target_os = "macos", test))]
mod per_build;

use crate::platform::MACHINE;
use std::fmt;

use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};
use tarmac_e2e::b64;

/// Prefix of a sealed value: `fdv1:` + base64url(nonce ‖ ciphertext ‖ tag). A stored value
/// without it is plaintext written before this build — sealed in place at launch.
pub const SEALED_PREFIX: &str = "fdv1:";

/// Keychain identity of the data key. Production keeps the bare service name; every other
/// build identity gets its own item (same rule as `voice::service_name_for`), so a test build
/// never reads or replaces production's key.
const KEYCHAIN_SERVICE: &str = "Flight Deck remote-access key";
const KEYCHAIN_ACCOUNT: &str = "data-key";
const PRODUCTION_IDENTIFIER: &str = "com.tosse.desktop";

/// Whether `stored` is a sealed value (as opposed to legacy plaintext, or empty).
pub fn is_sealed(stored: &str) -> bool {
    stored.starts_with(SEALED_PREFIX)
}

/// A secret that could not be sealed or opened, in words the user can act on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultError(pub String);

impl fmt::Display for VaultError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for VaultError {}

/// ChaCha20-Poly1305 under the data key. Every value is bound to its SLOT (`aad`: a meta key,
/// or a device key's id and generation), so a ciphertext copied into another row never opens.
pub struct SecretCipher {
    key: LessSafeKey,
    /// The same key as bytes, for the update that hands it to the next build.
    raw: [u8; 32],
    rng: SystemRandom,
}

impl SecretCipher {
    pub fn new(key: &[u8; 32]) -> Self {
        let unbound = UnboundKey::new(&CHACHA20_POLY1305, key).expect("a 32-byte key is a valid ChaCha20 key");
        Self { key: LessSafeKey::new(unbound), raw: *key, rng: SystemRandom::new() }
    }

    pub fn seal(&self, slot: &str, plaintext: &str) -> Result<String, VaultError> {
        let mut nonce = [0u8; NONCE_LEN];
        self.rng.fill(&mut nonce).map_err(|_| VaultError("the system random generator failed".into()))?;
        let mut sealed = plaintext.as_bytes().to_vec();
        self.key
            .seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(slot.as_bytes()), &mut sealed)
            .map_err(|_| VaultError("could not encrypt a secret".into()))?;
        let mut out = nonce.to_vec();
        out.extend_from_slice(&sealed);
        Ok(format!("{SEALED_PREFIX}{}", b64::encode(&out)))
    }

    pub fn open(&self, slot: &str, stored: &str) -> Result<String, VaultError> {
        let corrupt = || VaultError(format!("a stored secret ({slot}) does not open with this {MACHINE}'s key — it is corrupt or from another database"));
        let body = stored.strip_prefix(SEALED_PREFIX).ok_or_else(corrupt)?;
        let raw = b64::decode(body, "sealed secret").map_err(|_| corrupt())?;
        if raw.len() < NONCE_LEN {
            return Err(corrupt());
        }
        let (nonce, sealed) = raw.split_at(NONCE_LEN);
        let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| corrupt())?;
        let mut sealed = sealed.to_vec();
        let plain = self.key.open_in_place(nonce, Aad::from(slot.as_bytes()), &mut sealed).map_err(|_| corrupt())?;
        String::from_utf8(plain.to_vec()).map_err(|_| corrupt())
    }
}

/// How the store treats secrets.
pub enum SecretVault {
    /// No keychain on this platform, or a test store: secrets are kept as written.
    Plain,
    /// The data key is loaded: secrets are sealed on write, opened on read.
    Sealed(SecretCipher),
    /// The data key could not be loaded. Sealed secrets stay closed and no secret is written
    /// (never in clear next to sealed ones). `lost`: the key is GONE while the database still
    /// holds secrets sealed with it — nothing will ever open them again, which only a reset
    /// of remote access gets out of (the other reasons can pass: a locked keychain, a denied
    /// prompt).
    Unavailable { reason: String, lost: bool },
}

impl SecretVault {
    pub fn seal(&self, slot: &str, plaintext: &str) -> Result<String, VaultError> {
        // Empty means "none" (a retired legacy token): nothing to protect, and it must read
        // back as empty without a key.
        if plaintext.is_empty() {
            return Ok(String::new());
        }
        match self {
            SecretVault::Plain => Ok(plaintext.to_string()),
            SecretVault::Sealed(cipher) => cipher.seal(slot, plaintext),
            SecretVault::Unavailable { reason, .. } => Err(VaultError(reason.clone())),
        }
    }

    pub fn open(&self, slot: &str, stored: &str) -> Result<String, VaultError> {
        if !is_sealed(stored) {
            return Ok(stored.to_string());
        }
        match self {
            SecretVault::Sealed(cipher) => cipher.open(slot, stored),
            SecretVault::Unavailable { reason, .. } => Err(VaultError(reason.clone())),
            SecretVault::Plain => Err(VaultError(
                "a stored secret is encrypted, but no keychain key is loaded on this build".into(),
            )),
        }
    }

    /// The loaded data key, if there is one.
    pub fn data_key(&self) -> Option<[u8; 32]> {
        match self {
            SecretVault::Sealed(cipher) => Some(cipher.raw),
            _ => None,
        }
    }

    /// Why secrets can't be used right now, if they can't.
    pub fn problem(&self) -> Option<(&str, bool)> {
        match self {
            SecretVault::Unavailable { reason, lost } => Some((reason.as_str(), *lost)),
            _ => None,
        }
    }
}

/// The slot (AEAD associated data) of a `meta` secret.
pub fn meta_slot(key: &str) -> String {
    format!("meta:{key}")
}

/// The slot of one generation of a device's master secret.
pub fn device_key_slot(device_id: &str, generation: u32) -> String {
    format!("device_key:{device_id}:{generation}")
}

/// Where the data key lives. A trait so the decision logic ([`open_vault`]) is tested without
/// the real keychain — no test may touch it.
pub trait KeyStore {
    /// The stored key: `Ok(None)` ONLY when there is no such item.
    fn read(&self) -> Result<Option<[u8; 32]>, String>;
    fn write(&self, key: &[u8; 32]) -> Result<(), String>;
}

/// Load (or, on first use, create) the data key and say how the store must treat secrets.
/// `has_sealed`: the database already holds sealed secrets — a missing key is then a LOST
/// key, never replaced by a new one that would make them unreadable for good.
pub fn open_vault(keys: &dyn KeyStore, has_sealed: bool) -> SecretVault {
    match keys.read() {
        Ok(Some(key)) => SecretVault::Sealed(SecretCipher::new(&key)),
        Ok(None) if has_sealed => SecretVault::Unavailable {
            reason: format!(
                "This {MACHINE}'s remote-access secrets were encrypted with a keychain key that is gone \
                 (deleted, or this database comes from another {MACHINE}). They can't be read: reset remote \
                 access in Settings → Control, then pair your phones again."
            ),
            lost: true,
        },
        Ok(None) => {
            let mut key = [0u8; 32];
            if SystemRandom::new().fill(&mut key).is_err() {
                return unavailable("the system random generator failed".into());
            }
            // Written, then read back: a key that did not land would seal secrets nothing opens.
            match keys.write(&key).and_then(|_| keys.read()) {
                Ok(Some(stored)) if stored == key => SecretVault::Sealed(SecretCipher::new(&key)),
                Ok(_) => unavailable("the key came back altered or missing right after it was saved".into()),
                Err(e) => unavailable(e),
            }
        }
        Err(e) => unavailable(e),
    }
}

fn unavailable(cause: String) -> SecretVault {
    SecretVault::Unavailable {
        reason: format!("Flight Deck could not open its remote-access key in the keychain: {cause}"),
        lost: false,
    }
}

/// The keychain service name for build `identifier`.
fn service_name_for(identifier: &str) -> String {
    if identifier == PRODUCTION_IDENTIFIER {
        KEYCHAIN_SERVICE.to_string()
    } else {
        format!("{KEYCHAIN_SERVICE} ({identifier})")
    }
}

/// The platform keychain for build `identifier`, or `None` where there is none yet.
pub fn system_key_store(identifier: &str) -> Option<Box<dyn KeyStore>> {
    platform::store(service_name_for(identifier))
}

/// Hand the data key to the build of the app that was just installed at `binary`, so its
/// first launch reads the keychain without a prompt. Called between "update installed" and
/// "relaunch". Only macOS ties an item to a build; elsewhere there is nothing to do.
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
pub fn hand_over(binary: &std::path::Path, identifier: &str, key: &[u8; 32]) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if identifier == PRODUCTION_IDENTIFIER {
        return platform::hand_over(binary, platform::RELEASE_REQUIREMENT, identifier, key);
    }
    Ok(())
}

/// The other end of [`hand_over`]: when this process was started to receive the key, take it
/// and return the exit code. `None` on an ordinary launch.
pub fn adopt_if_asked() -> Option<i32> {
    #[cfg(target_os = "macos")]
    return platform::adopt_if_asked();
    #[cfg(not(target_os = "macos"))]
    None
}

fn decode_key(text: &str) -> Result<[u8; 32], String> {
    b64::decode_exact::<32>(text.trim(), "remote-access key")
        .map_err(|_| "the stored remote-access key is malformed".to_string())
}

#[cfg(target_os = "macos")]
mod platform {
    use super::per_build::{Items, PerBuildKeys};
    use super::{decode_key, service_name_for, KeyStore};
    use core_foundation::url::CFURL;
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    use security_framework::os::macos::code_signing::{Flags, SecRequirement, SecStaticCode};
    use security_framework::os::macos::keychain::SecKeychain;
    use security_framework::passwords::{generic_password, set_generic_password, PasswordOptions};
    use std::io::{Read, Write};
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    use tarmac_e2e::b64;

    /// `errSecItemNotFound`.
    const ITEM_NOT_FOUND: i32 = -25300;

    /// What every release satisfies, whatever its version: the designated requirement
    /// `release.yml` signs with. The key is handed to nothing else.
    pub(super) const RELEASE_REQUIREMENT: &str =
        "identifier \"com.tosse.desktop\" and certificate leaf = H\"2eb75c984971ac7f083775efa6f3c41bb6bd86f2\"";

    /// First argument of the child that receives the key; the second is the build identifier.
    /// ⚠️ A contract between VERSIONS: an installed app passes it to every later release, so
    /// a build that stopped handling it would open as a second app in the middle of an update.
    const ADOPT_FLAG: &str = "--adopt-remote-access-key";

    /// How long an update waits for the new build to take the key.
    const ADOPT_DEADLINE: Duration = Duration::from_secs(10);

    /// The login Keychain through `SecItem*`, called from this process: an item it creates
    /// trusts this app's signature only.
    struct LoginKeychain {
        service: String,
    }

    impl Items for LoginKeychain {
        fn read(&self, account: &str) -> Result<Option<String>, String> {
            match generic_password(PasswordOptions::new_generic_password(&self.service, account)) {
                Ok(bytes) => String::from_utf8(bytes)
                    .map(Some)
                    .map_err(|_| "the stored remote-access key is malformed".to_string()),
                Err(e) if e.code() == ITEM_NOT_FOUND => Ok(None),
                Err(e) => Err(describe(e)),
            }
        }

        fn write(&self, account: &str, value: &str) -> Result<(), String> {
            set_generic_password(&self.service, account, value.as_bytes()).map_err(describe)
        }

        fn accounts(&self) -> Result<Vec<String>, String> {
            let found = ItemSearchOptions::new()
                .class(ItemClass::generic_password())
                .service(&self.service)
                .load_attributes(true)
                .limit(Limit::All)
                .search();
            match found {
                Ok(items) => Ok(items.iter().filter_map(|i| i.simplify_dict()?.remove("acct")).collect()),
                Err(e) if e.code() == ITEM_NOT_FOUND => Ok(Vec::new()),
                Err(e) => Err(describe(e)),
            }
        }

        /// Through `/usr/bin/security`: `SecItemDelete` refuses an item made by another build
        /// (`errSecInvalidOwnerEdit`). Only names are passed, never a secret.
        fn delete(&self, account: &str) -> Result<(), String> {
            let out = Command::new("/usr/bin/security")
                .args(["delete-generic-password", "-s", &self.service, "-a", account])
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("failed to run /usr/bin/security: {e}"))?;
            if out.status.success() {
                return Ok(());
            }
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    }

    fn describe(e: security_framework::base::Error) -> String {
        format!("{e} (OSStatus {})", e.code())
    }

    extern "C" {
        /// libSystem: code-signing facts about a process, straight from the kernel.
        fn csops(pid: libc::pid_t, op: libc::c_uint, out: *mut libc::c_void, size: libc::size_t) -> libc::c_int;
    }

    /// This build's code hash, the one macOS identifies it by in the Keychain. `None` for
    /// unsigned code.
    fn running_code_hash() -> Option<String> {
        const CS_OPS_CDHASH: libc::c_uint = 5;
        let mut hash = [0u8; 20];
        // SAFETY: the buffer is exactly the 20 bytes CS_OPS_CDHASH writes.
        let rc = unsafe { csops(libc::getpid(), CS_OPS_CDHASH, hash.as_mut_ptr().cast(), hash.len()) };
        (rc == 0).then(|| hash.iter().map(|b| format!("{b:02x}")).collect())
    }

    fn keys(service: String) -> PerBuildKeys<LoginKeychain> {
        PerBuildKeys { items: LoginKeychain { service }, build: running_code_hash() }
    }

    pub(super) fn store(service: String) -> Option<Box<dyn KeyStore>> {
        Some(Box::new(keys(service)))
    }

    /// Start `binary` as the receiving end and write it the key on stdin — after checking its
    /// signature: the bundle is a folder any process of the user can write to.
    pub(super) fn hand_over(binary: &Path, requirement: &str, identifier: &str, key: &[u8; 32]) -> Result<(), String> {
        check_signature(binary, requirement)?;
        let mut child = Command::new(binary)
            .args([ADOPT_FLAG, identifier])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("the new version did not start: {e}"))?;
        // Taken, so it is closed here: the child reads to the end of its input.
        let sent = child.stdin.take().expect("stdin is piped").write_all(b64::encode(key).as_bytes());
        let deadline = Instant::now() + ADOPT_DEADLINE;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                outcome => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(match outcome {
                        Err(e) => format!("lost track of the new version: {e}"),
                        _ => "the new version did not take the key in time".into(),
                    });
                }
            }
        };
        if !status.success() {
            let mut said = String::new();
            let _ = child.stderr.take().expect("stderr is piped").read_to_string(&mut said);
            return Err(format!("the new version could not take the key ({status}): {}", said.trim()));
        }
        sent.map_err(|e| format!("the key did not reach the new version: {e}"))
    }

    fn check_signature(binary: &Path, requirement: &str) -> Result<(), String> {
        let requirement: SecRequirement = requirement.parse().map_err(describe)?;
        let url = CFURL::from_path(binary, false).ok_or("the new version's path is not valid")?;
        SecStaticCode::from_path(&url, Flags::NONE)
            .and_then(|code| code.check_validity(Flags::NONE, &requirement))
            .map_err(|e| format!("the installed app is not signed as Flight Deck: {}", describe(e)))
    }

    pub(super) fn adopt_if_asked() -> Option<i32> {
        let mut args = std::env::args_os().skip(1);
        if args.next()? != ADOPT_FLAG {
            return None;
        }
        let identifier = args.next().and_then(|a| a.into_string().ok());
        let taken = identifier.ok_or_else(|| "no build identifier given".to_string()).and_then(|identifier| {
            let mut text = String::new();
            std::io::stdin().take(256).read_to_string(&mut text).map_err(|e| format!("no key received: {e}"))?;
            // This runs while the app is restarting: fail rather than ask anything.
            let _no_prompt = SecKeychain::disable_user_interaction().map_err(describe)?;
            keys(service_name_for(&identifier)).adopt(&decode_key(&text)?)
        });
        Some(match taken {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("{e}");
                1
            }
        })
    }

    /// A REAL login-Keychain round trip through `SecItem*`: absent reads as `None` (the
    /// "not found" code is the one [`ITEM_NOT_FOUND`] names), written reads back, and this
    /// build's copy appears beside the base item. Ignored by default — it writes to the
    /// user's Keychain (then deletes the items). Run:
    /// `cargo test --lib -- --ignored --nocapture keychain_round_trip`.
    #[test]
    #[ignore = "writes to the login Keychain"]
    fn keychain_round_trip() {
        let keys = keys("Flight Deck remote-access key (test probe)".to_string());
        let wipe = || keys.items.accounts().unwrap().iter().for_each(|a| keys.items.delete(a).unwrap());
        wipe();
        assert_eq!(keys.read().unwrap(), None);
        keys.write(&[9; 32]).unwrap();
        assert_eq!(keys.read().unwrap(), Some([9; 32]));
        let mut accounts = keys.items.accounts().unwrap();
        accounts.sort();
        assert_eq!(accounts, ["data-key".to_string(), format!("data-key@{}", running_code_hash().unwrap())]);
        assert!(keys.adopt(&[3; 32]).is_err(), "a copy is never replaced by another key");
        assert_eq!(keys.read().unwrap(), Some([9; 32]));
        wipe();
        assert_eq!(keys.read().unwrap(), None);
    }

    /// The whole hand-over against a REAL app binary, another build than this test: it takes
    /// the key, then opens its own copy with prompts disabled (a second hand-over reads it
    /// back, and another key is refused as different), while this process cannot read it.
    /// Run: `cargo build && cargo test --lib -- --ignored --nocapture hands_the_key_to_a_real_build`.
    #[test]
    #[ignore = "writes to the login Keychain; needs a built app binary"]
    fn hands_the_key_to_a_real_build() {
        let identifier = "com.tosse.desktop.hand-over-probe";
        let exe = std::env::current_exe().unwrap();
        let app = exe.ancestors().nth(2).unwrap().join("tosse-code");
        let keys = keys(service_name_for(identifier));
        let wipe = || keys.items.accounts().unwrap().iter().for_each(|a| keys.items.delete(a).unwrap());
        // Any signature will do here; releases are held to RELEASE_REQUIREMENT.
        let give = |key| hand_over(&app, "! anchor apple", identifier, key);
        wipe();
        keys.items.write("data-key@an-older-build", &b64::encode(&[9; 32])).unwrap();
        give(&[9; 32]).unwrap();
        let accounts = keys.items.accounts().unwrap();
        assert!(accounts.len() == 1 && accounts[0] != "data-key@an-older-build", "{accounts:?}");
        give(&[9; 32]).unwrap();
        let refused = give(&[3; 32]).unwrap_err();
        assert!(refused.contains("already holds a different key"), "{refused}");
        let no_prompt = SecKeychain::disable_user_interaction().unwrap();
        assert!(keys.items.read(&accounts[0]).is_err(), "only the build that made the copy reads it");
        drop(no_prompt);
        wipe();
        assert!(keys.items.accounts().unwrap().is_empty());
    }

    #[test]
    fn the_key_is_handed_only_to_code_signed_as_asked() {
        let apple = Path::new("/usr/bin/true");
        check_signature(apple, "anchor apple").unwrap();
        let refused = hand_over(apple, RELEASE_REQUIREMENT, "com.tosse.desktop", &[1; 32]).unwrap_err();
        assert!(refused.contains("not signed as Flight Deck"), "{refused}");
    }

    /// The release workflow refuses to ship a build whose certificate is not this one.
    #[test]
    fn the_release_requirement_names_the_certificate_releases_are_signed_with() {
        let workflow = include_str!("../../.github/workflows/release.yml");
        let leaf = workflow.split("EXPECTED_LEAF=\"").nth(1).and_then(|rest| rest.split('"').next()).expect("the pinned leaf");
        assert!(RELEASE_REQUIREMENT.contains(&format!("certificate leaf = H\"{leaf}\"")), "{leaf}");
        RELEASE_REQUIREMENT.parse::<SecRequirement>().unwrap();
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{decode_key, KeyStore, KEYCHAIN_ACCOUNT};
    use tarmac_e2e::b64;

    struct SecretService {
        service: String,
    }

    impl KeyStore for SecretService {
        fn read(&self) -> Result<Option<[u8; 32]>, String> {
            crate::linux_secrets::read(&self.service, KEYCHAIN_ACCOUNT)?.map(|t| decode_key(&t)).transpose()
        }

        fn write(&self, key: &[u8; 32]) -> Result<(), String> {
            crate::linux_secrets::write(&self.service, KEYCHAIN_ACCOUNT, &b64::encode(key))
        }
    }

    pub(super) fn store(service: String) -> Option<Box<dyn KeyStore>> {
        Some(Box::new(SecretService { service }))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod platform {
    use super::KeyStore;

    pub(super) fn store(_service: String) -> Option<Box<dyn KeyStore>> {
        None
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::Mutex;

    /// An in-memory keychain.
    #[derive(Default)]
    pub(crate) struct MemoryKeys {
        pub key: Mutex<Option<[u8; 32]>>,
        pub fail_read: Option<String>,
        pub fail_write: Option<String>,
    }

    impl KeyStore for MemoryKeys {
        fn read(&self) -> Result<Option<[u8; 32]>, String> {
            match &self.fail_read {
                Some(e) => Err(e.clone()),
                None => Ok(*self.key.lock().unwrap()),
            }
        }
        fn write(&self, key: &[u8; 32]) -> Result<(), String> {
            if let Some(e) = &self.fail_write {
                return Err(e.clone());
            }
            *self.key.lock().unwrap() = Some(*key);
            Ok(())
        }
    }

    pub(crate) fn test_vault() -> SecretVault {
        SecretVault::Sealed(SecretCipher::new(&[7; 32]))
    }

    #[test]
    fn a_sealed_secret_opens_only_in_its_slot_and_with_its_key() {
        let cipher = SecretCipher::new(&[1; 32]);
        let sealed = cipher.seal("meta:remote_mac_token", "mac-secret").unwrap();
        assert!(is_sealed(&sealed));
        assert!(!sealed.contains("mac-secret"));
        assert_eq!(cipher.open("meta:remote_mac_token", &sealed).unwrap(), "mac-secret");
        // Two seals of the same value differ (fresh nonce).
        assert_ne!(sealed, cipher.seal("meta:remote_mac_token", "mac-secret").unwrap());
        // Moved to another row, or opened with another key: refused, never garbage.
        assert!(cipher.open("meta:remote_phone_token", &sealed).is_err());
        assert!(SecretCipher::new(&[2; 32]).open("meta:remote_mac_token", &sealed).is_err());
        let mut tampered = sealed.clone();
        tampered.pop();
        tampered.push(if sealed.ends_with('A') { 'B' } else { 'A' });
        assert!(cipher.open("meta:remote_mac_token", &tampered).is_err());
    }

    #[test]
    fn plaintext_and_empty_values_read_back_as_they_are() {
        for vault in [SecretVault::Plain, test_vault(), SecretVault::Unavailable { reason: "x".into(), lost: false }] {
            assert_eq!(vault.open("s", "legacy-plain").unwrap(), "legacy-plain");
            assert_eq!(vault.open("s", "").unwrap(), "");
            assert_eq!(vault.seal("s", "").unwrap(), "", "empty stays empty (a retired token)");
        }
    }

    #[test]
    fn without_a_key_nothing_is_written_and_nothing_sealed_opens() {
        let down = SecretVault::Unavailable { reason: "the keychain is locked".into(), lost: false };
        let sealed = test_vault().seal("s", "v").unwrap();
        assert_eq!(down.seal("s", "v").unwrap_err().0, "the keychain is locked");
        assert_eq!(down.open("s", &sealed).unwrap_err().0, "the keychain is locked");
        assert!(SecretVault::Plain.open("s", &sealed).is_err(), "a sealed value never reads as its ciphertext");
    }

    #[test]
    fn the_first_launch_creates_the_key_and_the_next_one_reads_it() {
        let keys = MemoryKeys::default();
        let SecretVault::Sealed(first) = open_vault(&keys, false) else { panic!("sealed") };
        let sealed = first.seal("s", "v").unwrap();
        let SecretVault::Sealed(again) = open_vault(&keys, true) else { panic!("sealed") };
        assert_eq!(again.open("s", &sealed).unwrap(), "v");
    }

    #[test]
    fn a_missing_key_with_sealed_secrets_is_lost_and_never_replaced() {
        let keys = MemoryKeys::default();
        let vault = open_vault(&keys, true);
        assert!(matches!(vault, SecretVault::Unavailable { lost: true, .. }));
        assert!(keys.key.lock().unwrap().is_none(), "no new key over secrets it can't open");
    }

    #[test]
    fn a_keychain_error_is_unavailable_not_lost() {
        let keys = MemoryKeys { fail_read: Some("User interaction is not allowed.".into()), ..Default::default() };
        match open_vault(&keys, true) {
            SecretVault::Unavailable { reason, lost } => {
                assert!(!lost);
                assert!(reason.contains("User interaction is not allowed."), "{reason}");
            }
            _ => panic!("unavailable"),
        }
        let keys = MemoryKeys { fail_write: Some("denied".into()), ..Default::default() };
        assert!(matches!(open_vault(&keys, false), SecretVault::Unavailable { lost: false, .. }));
    }

    #[test]
    fn test_builds_get_their_own_keychain_item() {
        assert_eq!(service_name_for("com.tosse.desktop"), "Flight Deck remote-access key");
        assert_eq!(service_name_for("com.tosse.desktop.dev"), "Flight Deck remote-access key (com.tosse.desktop.dev)");
    }
}
