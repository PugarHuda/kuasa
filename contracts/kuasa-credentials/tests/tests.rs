//! What Kuasa Cover relies on from the CIS-4 registry it runs as the "insured" credential issuer: only the issuer
//! registers, one credential per holder key, revocation when the policy ends (and restore), expiry and start dates.
use concordium_smart_contract_testing::*;
use concordium_std::{AccountAddress, PublicKeyEd25519, Timestamp};
use concordium_cis2::MetadataUrl;
use kuasa_credentials::*;

const ISSUER: AccountAddress = AccountAddress([1; 32]);
const OTHER: AccountAddress = AccountAddress([2; 32]);
const SIGNER: Signer = Signer::with_one_key();
const HOLDER: PublicKeyEd25519 = PublicKeyEd25519([7; 32]);
const NOW: u64 = 10_000;

fn url(u: &str) -> MetadataUrl { MetadataUrl { url: u.into(), hash: None } }

fn setup() -> (Chain, ContractAddress) {
    let mut chain = Chain::builder().block_time(Timestamp::from_timestamp_millis(NOW)).build().unwrap();
    for a in [ISSUER, OTHER] { chain.create_account(Account::new(a, Amount::from_ccd(1_000))); }
    let m = chain.module_deploy_v1(SIGNER, ISSUER, module_load_v1("concordium-out/module.wasm.v1").expect("build the module first")).unwrap().module_reference;
    let p = InitParams { issuer_metadata: url("https://kuasa-explorer.vercel.app/issuer.json"), credential_type: CredentialType { credential_type: "KuasaInsured".into() }, schema: SchemaRef { schema_ref: url("https://kuasa-explorer.vercel.app/insured-schema.json") }, issuer_account: None, issuer_key: PublicKeyEd25519([9; 32]), revocation_keys: vec![] };
    let c = chain.contract_init(SIGNER, ISSUER, Energy::from(10_000), InitContractPayload { amount: Amount::zero(), mod_ref: m, init_name: OwnedContractName::new_unchecked("init_credential_registry".into()), param: OwnedParameter::from_serial(&p).unwrap() }).unwrap().contract_address;
    (chain, c)
}

fn call<P: concordium_std::Serial>(chain: &mut Chain, c: ContractAddress, from: AccountAddress, name: &str, p: &P) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    chain.contract_update(SIGNER, from, Address::Account(from), Energy::from(100_000), UpdateContractPayload {
        amount: Amount::zero(), address: c, receive_name: OwnedReceiveName::new_unchecked(format!("credential_registry.{name}")), message: OwnedParameter::from_serial(p).unwrap(),
    })
}

fn register(chain: &mut Chain, c: ContractAddress, from: AccountAddress, holder: PublicKeyEd25519, from_ms: u64, until_ms: Option<u64>) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let info = CredentialInfo { holder_id: holder, holder_revocable: false, valid_from: Timestamp::from_timestamp_millis(from_ms), valid_until: until_ms.map(Timestamp::from_timestamp_millis), metadata_url: url("https://kuasa-explorer.vercel.app/insured.json") };
    call(chain, c, from, "registerCredential", &RegisterCredentialParam { credential_info: info, auxiliary_data: vec![] })
}

fn status(chain: &Chain, c: ContractAddress, holder: PublicKeyEd25519) -> CredentialStatus {
    chain.contract_invoke(OTHER, Address::Account(OTHER), Energy::from(50_000), UpdateContractPayload {
        amount: Amount::zero(), address: c, receive_name: OwnedReceiveName::new_unchecked("credential_registry.credentialStatus".into()), message: OwnedParameter::from_serial(&holder).unwrap(),
    }).unwrap().parse_return_value().unwrap()
}

#[test]
fn only_the_issuer_registers_an_insured_credential() {
    let (mut chain, c) = setup();
    assert!(register(&mut chain, c, OTHER, HOLDER, 0, None).is_err(), "a stranger cannot issue 'insured'");
    register(&mut chain, c, ISSUER, HOLDER, 0, Some(NOW + 1_000_000)).unwrap();
    assert_eq!(status(&chain, c, HOLDER), CredentialStatus::Active);
}

#[test]
fn one_credential_per_holder_key() {
    let (mut chain, c) = setup();
    register(&mut chain, c, ISSUER, HOLDER, 0, None).unwrap();
    assert!(register(&mut chain, c, ISSUER, HOLDER, 0, None).is_err(), "the same holder key twice is refused");
}

#[test]
fn the_issuer_revokes_when_the_policy_ends_and_can_restore() {
    let (mut chain, c) = setup();
    register(&mut chain, c, ISSUER, HOLDER, 0, None).unwrap();
    let revoke = RevokeCredentialIssuerParam { credential_id: HOLDER, reason: Some(Reason { reason: "policy ended".into() }), auxiliary_data: vec![] };
    assert!(call(&mut chain, c, OTHER, "revokeCredentialIssuer", &revoke).is_err(), "only the issuer revokes");
    call(&mut chain, c, ISSUER, "revokeCredentialIssuer", &revoke).unwrap();
    assert_eq!(status(&chain, c, HOLDER), CredentialStatus::Revoked, "a verifier now sees the agent as not insured");
    call(&mut chain, c, ISSUER, "restoreCredential", &RestoreCredentialIssuerParam { credential_id: HOLDER, reason: None }).unwrap();
    assert_eq!(status(&chain, c, HOLDER), CredentialStatus::Active);
}

#[test]
fn a_credential_expires_with_its_cover_and_starts_with_it() {
    let (mut chain, c) = setup();
    let ended = PublicKeyEd25519([8; 32]);
    let later = PublicKeyEd25519([6; 32]);
    register(&mut chain, c, ISSUER, ended, 0, Some(NOW - 1)).unwrap();
    register(&mut chain, c, ISSUER, later, NOW + 60_000, None).unwrap();
    assert_eq!(status(&chain, c, ended), CredentialStatus::Expired, "cover past its end proves nothing");
    assert_eq!(status(&chain, c, later), CredentialStatus::NotActivated, "cover not yet started proves nothing");
}

#[test]
fn only_the_issuer_changes_the_issuer_metadata() {
    let (mut chain, c) = setup();
    assert!(call(&mut chain, c, OTHER, "updateIssuerMetadata", &url("https://evil.example/issuer.json")).is_err());
    call(&mut chain, c, ISSUER, "updateIssuerMetadata", &url("https://kuasa-explorer.vercel.app/issuer-v2.json")).unwrap();
}
