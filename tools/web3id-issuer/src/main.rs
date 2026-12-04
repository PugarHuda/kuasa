//! Issuer side of a Web3 ID credential: reads JSON on stdin, writes JSON on stdout.
//! in:  { global, values: {name: Web3IdAttribute}, holder: <hex ed25519 public key>,
//!        issuer: {index, subindex}, signKey: <hex ed25519 secret key> }
//! out: { randomness: {name: hex}, signature: hex }
//! The holder keeps the values and the randomness, and proves statements about them in zero knowledge;
//! the commitments, signed here by the issuer key published in the CIS-4 registry, bind those values to it.
//! ponytail: a one-shot CLI the insurer calls; a long-running signer service is the upgrade.
use concordium_base::{
    base::ContractAddress,
    id::{constants::ArCurve, types::GlobalContext},
    pedersen_commitment::Randomness,
    web3id::{CredentialHolderId, SignedCommitments, Web3IdAttribute},
};
use std::{collections::BTreeMap, io::Read};

fn main() {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input).expect("stdin");
    let v: serde_json::Value = serde_json::from_str(&input).expect("json");
    let global: GlobalContext<ArCurve> = serde_json::from_value(v["global"].clone()).expect("global");
    let values: BTreeMap<String, Web3IdAttribute> = serde_json::from_value(v["values"].clone()).expect("values");
    let holder: CredentialHolderId = v["holder"].as_str().expect("holder").parse().expect("holder key");
    let issuer = ContractAddress::new(v["issuer"]["index"].as_u64().expect("index"), v["issuer"]["subindex"].as_u64().unwrap_or(0));
    let key: [u8; 32] = hex::decode(v["signKey"].as_str().expect("signKey")).expect("hex").try_into().expect("32 bytes");
    let signer = ed25519_dalek::SigningKey::from_bytes(&key);
    let mut rng = rand::thread_rng();
    let randomness: BTreeMap<String, Randomness<ArCurve>> = values.keys().map(|k| (k.clone(), Randomness::generate(&mut rng))).collect();
    let signed = SignedCommitments::from_secrets(&global, &values, &randomness, &holder, &signer, issuer).expect("names match");
    let out = serde_json::json!({
        "randomness": serde_json::to_value(&randomness).expect("randomness"),
        "signature": hex::encode(signed.signature.to_bytes()),
    });
    println!("{out}");
}
