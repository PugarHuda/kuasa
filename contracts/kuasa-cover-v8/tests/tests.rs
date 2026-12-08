use concordium_smart_contract_testing::*;
use concordium_std::{AccountAddress, ContractAddress, HashSha2256, Timestamp};
use kuasa_cover_v8::*;

const OWNER: AccountAddress = AccountAddress([1; 32]);
const PAYER: AccountAddress = AccountAddress([2; 32]);
const OPERATOR: AccountAddress = AccountAddress([3; 32]);
const STRANGER: AccountAddress = AccountAddress([4; 32]);
const MERCHANT: AccountAddress = AccountAddress([5; 32]);
const POOL: AccountAddress = AccountAddress([6; 32]);
const SIGNER: Signer = Signer::with_one_key();
const MANDATE_ID: HashSha2256 = HashSha2256([7; 32]);
const ORDER_A: HashSha2256 = HashSha2256([10; 32]);
const ORDER_B: HashSha2256 = HashSha2256([11; 32]);
const EUR: u64 = 1_000_000;
const BOND: Amount = Amount::from_ccd(1);

/// Registry params, serialised exactly like kuasa-registry's IssueParams.
#[derive(concordium_std::Serial)]
struct RegistryIssue {
    id: HashSha2256,
    payer: AccountAddress,
    agent_registry: ContractAddress,
    agent_token: String,
    uri: String,
    max_total: u64,
    valid_until: Timestamp,
    recorders: Vec<AccountAddress>,
}

#[derive(concordium_std::Serial)]
struct RegistryRevoke {
    id: HashSha2256,
    reason: HashSha2256,
}

struct T {
    chain: Chain,
    registry: ContractAddress,
    cover: ContractAddress,
}

fn deploy(chain: &mut Chain, path: &str, init: &str, param: OwnedParameter) -> ContractAddress {
    let module = module_load_v1(path).unwrap_or_else(|_| panic!("build {path} first (cargo concordium build)"));
    let m = chain.module_deploy_v1(SIGNER, OWNER, module).unwrap();
    chain
        .contract_init(SIGNER, OWNER, Energy::from(10_000), InitContractPayload {
            amount: Amount::zero(),
            mod_ref: m.module_reference,
            init_name: OwnedContractName::new_unchecked(init.into()),
            param,
        })
        .unwrap()
        .contract_address
}

fn setup() -> T {
    let mut chain = Chain::builder().block_time(Timestamp::from_timestamp_millis(1_000)).build().unwrap();
    for a in [OWNER, PAYER, OPERATOR, STRANGER, MERCHANT, POOL] {
        chain.create_account(Account::new(a, Amount::from_ccd(1_000)));
    }
    let registry = deploy(&mut chain, "../kuasa-registry-v2/concordium-out/module.wasm.v1", "init_kuasa", OwnedParameter::empty());
    let cover = deploy(&mut chain, "concordium-out/module.wasm.v1", "init_kuasa_cover",
        OwnedParameter::from_serial(&InitParams { operator: OPERATOR, registry, auto_pay_limit: 25 * EUR, objection_window_ms: 60_000, objection_bond: BOND, pool: POOL }).unwrap());
    let mut t = T { chain, registry, cover };
    let issue = RegistryIssue {
        id: MANDATE_ID, payer: PAYER, agent_registry: ContractAddress::new(12802, 0), agent_token: "ee04".into(),
        uri: "https://k.example/m".into(), max_total: 150 * EUR, valid_until: Timestamp::from_timestamp_millis(1_000_000), recorders: vec![MERCHANT],
    };
    upd(&mut t.chain, registry, OWNER, "kuasa.issue", &issue).unwrap();
    t
}

fn upd<P: concordium_std::Serial>(chain: &mut Chain, c: ContractAddress, from: AccountAddress, name: &str, p: &P) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    upd_paying(chain, c, from, name, p, Amount::zero())
}

fn upd_paying<P: concordium_std::Serial>(chain: &mut Chain, c: ContractAddress, from: AccountAddress, name: &str, p: &P, amount: Amount) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    chain.contract_update(SIGNER, from, Address::Account(from), Energy::from(50_000), UpdateContractPayload {
        amount,
        address: c,
        receive_name: OwnedReceiveName::new_unchecked(name.into()),
        message: OwnedParameter::from_serial(p).unwrap(),
    })
}

fn call<P: concordium_std::Serial>(t: &mut T, from: AccountAddress, name: &str, p: &P) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let c = t.cover;
    upd(&mut t.chain, c, from, &format!("kuasa_cover.{name}"), p)
}

fn pay<P: concordium_std::Serial>(t: &mut T, from: AccountAddress, name: &str, p: &P, amount: Amount) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let c = t.cover;
    upd_paying(&mut t.chain, c, from, &format!("kuasa_cover.{name}"), p, amount)
}

fn view<P: concordium_std::Serial, R: concordium_std::Deserial>(t: &T, name: &str, p: &P) -> R {
    t.chain
        .contract_invoke(OWNER, Address::Account(OWNER), Energy::from(50_000), UpdateContractPayload {
            amount: Amount::zero(),
            address: t.cover,
            receive_name: OwnedReceiveName::new_unchecked(format!("kuasa_cover.{name}")),
            message: OwnedParameter::from_serial(p).unwrap(),
        })
        .unwrap()
        .parse_return_value()
        .unwrap()
}

fn policy_params() -> IssuePolicy {
    IssuePolicy {
        holder: OWNER, agent_payer: PAYER, agent_token: "ee04".into(), mandate: MandateKey { owner: OWNER, id: MANDATE_ID },
        kind: PolicyKind::Period, limit: 100 * EUR, deductible: EUR, premium: 2 * EUR, premium_tx: HashSha2256([9; 32]),
        valid_until: Timestamp::from_timestamp_millis(50_000),
    }
}

fn issue(t: &mut T) -> u64 {
    call(t, OPERATOR, "issuePolicy", &policy_params()).unwrap().parse_return_value().unwrap()
}

fn claim(orders: Vec<HashSha2256>) -> FileClaim {
    FileClaim { policy_id: 0, kind: ClaimKind::AgentMistake, amount: 24 * EUR, evidence: HashSha2256([12; 32]), orders }
}

fn cover_of(t: &T, order: Option<HashSha2256>) -> CoverView {
    view(t, "coverOf", &CoverQuery { payer: PAYER, order })
}

#[test]
fn issue_requires_active_matching_mandate() {
    let mut t = setup();
    let mut p = policy_params();
    p.holder = STRANGER;
    assert!(call(&mut t, OPERATOR, "issuePolicy", &p).is_err(), "holder must be the mandate owner");
    let mut p = policy_params();
    p.agent_payer = STRANGER;
    assert!(call(&mut t, OPERATOR, "issuePolicy", &p).is_err(), "payer must match the mandate");
    let mut p = policy_params();
    p.limit = 151 * EUR;
    assert!(call(&mut t, OPERATOR, "issuePolicy", &p).is_err(), "limit must not exceed the mandate budget");
    let mut p = policy_params();
    p.mandate.id = HashSha2256([99; 32]);
    assert!(call(&mut t, OPERATOR, "issuePolicy", &p).is_err(), "unknown mandate");

    let reg = t.registry;
    upd(&mut t.chain, reg, OWNER, "kuasa.revoke", &RegistryRevoke { id: MANDATE_ID, reason: HashSha2256([0; 32]) }).unwrap();
    assert!(call(&mut t, OPERATOR, "issuePolicy", &policy_params()).is_err(), "revoked mandate");
}

#[test]
fn period_cover_view() {
    let mut t = setup();
    assert_eq!(cover_of(&t, None), CoverView { period_remaining: 0, order_limit: 0, policy_id: None });
    let id = issue(&mut t);
    assert_eq!(cover_of(&t, None), CoverView { period_remaining: 100 * EUR, order_limit: 0, policy_id: Some(id) });
    t.chain.tick_block_time(Duration::from_millis(60_000)).unwrap();
    assert_eq!(cover_of(&t, None).period_remaining, 0, "expired cover is gone");
}

#[test]
fn order_cover_view() {
    let mut t = setup();
    let mut p = policy_params();
    p.kind = PolicyKind::Order(ORDER_A);
    p.limit = 60 * EUR;
    call(&mut t, OPERATOR, "issuePolicy", &p).unwrap();
    assert_eq!(cover_of(&t, Some(ORDER_A)).order_limit, 60 * EUR);
    assert_eq!(cover_of(&t, Some(ORDER_B)).order_limit, 0);
    assert_eq!(cover_of(&t, None).period_remaining, 0, "an order policy is not period cover");
}

#[test]
fn claim_lifecycle() {
    let mut t = setup();
    issue(&mut t);
    let cid: u64 = call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A, ORDER_B])).unwrap().parse_return_value().unwrap();
    call(&mut t, OPERATOR, "assessClaim", &AssessParams { claim_id: cid, ok: true, reason: HashSha2256([1; 32]) }).unwrap();
    assert!(!view::<_, bool>(&t, "claimsAuthorized", &cid), "not before a human approves");
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: cid, approve: true }).unwrap();
    assert!(view::<_, bool>(&t, "claimsAuthorized", &cid));
    call(&mut t, OPERATOR, "recordPayout", &PayoutParams { claim_id: cid, payout_tx: HashSha2256([2; 32]), amount: 23 * EUR }).unwrap();
    assert!(!view::<_, bool>(&t, "claimsAuthorized", &cid), "paid claims are not authorised again");
    let c: Option<Claim> = view(&t, "claim", &cid);
    assert_eq!(c.unwrap().status, ClaimStatus::Paid { payout_tx: HashSha2256([2; 32]) });
    let p: Option<Policy> = view(&t, "policy", &0u64);
    assert_eq!(p.unwrap().paid_out, 23 * EUR);
    assert_eq!(cover_of(&t, None).period_remaining, 77 * EUR);
}

#[test]
fn approve_requires_positive_assessment() {
    let mut t = setup();
    issue(&mut t);
    let cid: u64 = call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A])).unwrap().parse_return_value().unwrap();
    assert!(call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: cid, approve: true }).is_err(), "not assessed yet");
    call(&mut t, OPERATOR, "assessClaim", &AssessParams { claim_id: cid, ok: false, reason: HashSha2256([1; 32]) }).unwrap();
    assert!(call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: cid, approve: true }).is_err(), "negative assessment");
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: cid, approve: false }).unwrap();
    call(&mut t, OPERATOR, "markFraud", &FraudParams { claim_id: cid, disclosure: HashSha2256([3; 32]) }).unwrap();
    let c: Option<Claim> = view(&t, "claim", &cid);
    assert_eq!(c.unwrap().status, ClaimStatus::Fraud { disclosure: HashSha2256([3; 32]) });
}

#[test]
fn duplicate_order_claim_rejected() {
    let mut t = setup();
    issue(&mut t);
    call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A])).unwrap();
    assert!(call(&mut t, OWNER, "fileClaim", &claim(vec![ORDER_A])).is_err());
    assert!(call(&mut t, PAYER, "fileClaim", &claim(vec![])).is_err(), "at least one order");
    assert!(call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_B, HashSha2256([20; 32]), HashSha2256([21; 32])])).is_err(), "at most two");
}

#[test]
fn payout_over_limit_rejected() {
    let mut t = setup();
    issue(&mut t);
    let cid: u64 = call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A])).unwrap().parse_return_value().unwrap();
    call(&mut t, OPERATOR, "assessClaim", &AssessParams { claim_id: cid, ok: true, reason: HashSha2256([1; 32]) }).unwrap();
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: cid, approve: true }).unwrap();
    assert!(call(&mut t, OPERATOR, "recordPayout", &PayoutParams { claim_id: cid, payout_tx: HashSha2256([2; 32]), amount: 101 * EUR }).is_err());
}

#[test]
fn only_payer_or_holder_may_file_buyer_claims() {
    let mut t = setup();
    issue(&mut t);
    assert!(call(&mut t, STRANGER, "fileClaim", &claim(vec![ORDER_A])).is_err());
    call(&mut t, OWNER, "fileClaim", &claim(vec![ORDER_A])).unwrap();
    let mut m = claim(vec![ORDER_B]);
    m.kind = ClaimKind::MerchantLoss;
    call(&mut t, MERCHANT, "fileClaim", &m).unwrap();
}

#[test]
fn operator_only_entrypoints_reject_others() {
    let mut t = setup();
    assert!(call(&mut t, STRANGER, "issuePolicy", &policy_params()).is_err());
    issue(&mut t);
    let cid: u64 = call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A])).unwrap().parse_return_value().unwrap();
    assert!(call(&mut t, STRANGER, "assessClaim", &AssessParams { claim_id: cid, ok: true, reason: HashSha2256([1; 32]) }).is_err());
    assert!(call(&mut t, PAYER, "decideClaim", &DecideParams { claim_id: cid, approve: true }).is_err());
    assert!(call(&mut t, OWNER, "cancelPolicy", &0u64).is_ok(), "holder may cancel");
    assert!(call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_B])).is_err(), "cancelled policy");
}

fn hex(b: Vec<u8>) -> String { b.iter().map(|x| format!("{x:02x}")).collect() }

/// Wire-format vectors shared with packages/core/test/cover.test.ts. Regenerate together.
fn vectors() -> Vec<(&'static str, String)> {
    use concordium_std::to_bytes;
    let mut t = setup();
    let pid = issue(&mut t);
    let cid: u64 = call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A, ORDER_B])).unwrap().parse_return_value().unwrap();
    let raw = |t: &T, name: &str, p: Vec<u8>| -> String {
        hex(t.chain.contract_invoke(OWNER, Address::Account(OWNER), Energy::from(50_000), UpdateContractPayload {
            amount: Amount::zero(), address: t.cover, receive_name: OwnedReceiveName::new_unchecked(format!("kuasa_cover.{name}")),
            message: OwnedParameter::new_unchecked(p),
        }).unwrap().return_value)
    };
    let mut order_policy = policy_params();
    order_policy.kind = PolicyKind::Order(ORDER_A);
    vec![
        ("ISSUE_POLICY", hex(to_bytes(&policy_params()))),
        ("ISSUE_ORDER_POLICY", hex(to_bytes(&order_policy))),
        ("FILE_CLAIM", hex(to_bytes(&claim(vec![ORDER_A, ORDER_B])))),
        ("ASSESS", hex(to_bytes(&AssessParams { claim_id: 3, ok: true, reason: HashSha2256([1; 32]) }))),
        ("DECIDE", hex(to_bytes(&DecideParams { claim_id: 3, approve: false }))),
        ("PAYOUT", hex(to_bytes(&PayoutParams { claim_id: 3, payout_tx: HashSha2256([2; 32]), amount: 23 * EUR }))),
        ("FRAUD", hex(to_bytes(&FraudParams { claim_id: 3, disclosure: HashSha2256([3; 32]) }))),
        ("COVER_QUERY", hex(to_bytes(&CoverQuery { payer: PAYER, order: Some(ORDER_A) }))),
        ("COVER_VIEW", raw(&t, "coverOf", to_bytes(&CoverQuery { payer: PAYER, order: None }))),
        ("POLICY_VIEW", raw(&t, "policy", to_bytes(&pid))),
        ("CLAIM_VIEW", raw(&t, "claim", to_bytes(&cid))),
        ("SET_TERMS", hex(to_bytes(&SetTerms { policy_id: 3, terms: Terms { auto_pay_limit: 5 * EUR, objection_window_ms: 120_000, intent: Some(HashSha2256([4; 32])) } }))),
        ("TERMS_VIEW", { call(&mut t, OPERATOR, "setTerms", &SetTerms { policy_id: pid, terms: Terms { auto_pay_limit: 5 * EUR, objection_window_ms: 120_000, intent: None } }).unwrap(); raw(&t, "terms", to_bytes(&pid)) }),
        ("BOND_VIEW", { pay(&mut t, OWNER, "postBond", &PAYER, Amount::from_ccd(10)).unwrap(); raw(&t, "bondOf", to_bytes(&PAYER)) }),
    ]
}

#[test]
#[ignore]
fn print_vectors() {
    for (k, v) in vectors() { println!("{k}={v}"); }
}

/// Pins the wire format to packages/core/test/cover-vectors.json, which the TS codec tests use.
#[test]
fn wire_format_matches_typescript_codec() {
    let json = std::fs::read_to_string("../../packages/core/test/cover-vectors.json").unwrap();
    for (k, v) in vectors() {
        assert!(json.contains(&format!("\"{k}\": \"{v}\"")), "{k} drifted; run print_vectors and update the JSON + TS codec");
    }
}

#[test]
fn merchant_loss_only_from_mandate_recorders() {
    let mut t = setup();
    issue(&mut t);
    let mut m = claim(vec![ORDER_A]);
    m.kind = ClaimKind::MerchantLoss;
    assert!(call(&mut t, STRANGER, "fileClaim", &m).is_err(), "a stranger cannot squat orders via MerchantLoss");
    call(&mut t, MERCHANT, "fileClaim", &m).unwrap();
}

#[test]
fn rejected_claim_releases_its_orders() {
    let mut t = setup();
    issue(&mut t);
    let cid: u64 = call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A])).unwrap().parse_return_value().unwrap();
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: cid, approve: false }).unwrap();
    call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A])).unwrap();
}

#[test]
fn claims_window_closes_30_days_after_expiry() {
    let mut t = setup();
    issue(&mut t); // valid_until = 50_000 ms
    t.chain.tick_block_time(Duration::from_millis(50_000 + 29 * 86_400_000)).unwrap();
    call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A])).unwrap();
    t.chain.tick_block_time(Duration::from_millis(2 * 86_400_000)).unwrap();
    assert!(call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_B])).is_err());
}

fn assessed_claim(t: &mut T, kind: ClaimKind, amount: u64) -> u64 {
    issue(t);
    let mut c = claim(vec![ORDER_A, ORDER_B]);
    c.kind = kind;
    c.amount = amount;
    if kind != ClaimKind::AgentMistake { c.orders = vec![ORDER_A]; }
    let from = if kind == ClaimKind::MerchantLoss { MERCHANT } else { PAYER };
    let id: u64 = call(t, from, "fileClaim", &c).unwrap().parse_return_value().unwrap();
    call(t, OPERATOR, "assessClaim", &AssessParams { claim_id: id, ok: true, reason: HashSha2256([1; 32]) }).unwrap();
    id
}

#[test]
fn rules_are_public() {
    let t = setup();
    let r: AutoRules = view(&t, "rules", &());
    assert_eq!(r, AutoRules { auto_pay_limit: 25 * EUR, objection_window_ms: 60_000 });
}

#[test]
fn auto_approve_only_after_the_window_and_within_the_limit() {
    let mut t = setup();
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 24 * EUR);
    assert!(call(&mut t, OPERATOR, "autoApprove", &id).is_err(), "inside the objection window");
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(call(&mut t, STRANGER, "autoApprove", &id).is_err(), "operator only");
    call(&mut t, OPERATOR, "autoApprove", &id).unwrap();
    let auth: bool = view(&t, "claimsAuthorized", &id);
    assert!(auth);
}

#[test]
fn auto_approve_refuses_big_claims_and_wrong_items() {
    let mut t = setup();
    let big = assessed_claim(&mut t, ClaimKind::AgentMistake, 40 * EUR); // due 39 > 25
    let mut t2 = setup();
    let wrong = assessed_claim(&mut t2, ClaimKind::WrongItem, 5 * EUR);
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    t2.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(call(&mut t, OPERATOR, "autoApprove", &big).is_err(), "above the auto-pay limit");
    assert!(call(&mut t2, OPERATOR, "autoApprove", &wrong).is_err(), "a wrong item needs a human");
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: big, approve: true }).unwrap(); // a human still can
}

#[test]
fn parties_can_object_inside_the_window_and_block_auto_approval() {
    let mut t = setup();
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 24 * EUR);
    assert!(pay(&mut t, STRANGER, "objectClaim", &id, BOND).is_err(), "strangers cannot object");
    assert!(call(&mut t, MERCHANT, "objectClaim", &id).is_err(), "v3: an objection needs its bond");
    pay(&mut t, MERCHANT, "objectClaim", &id, BOND).unwrap(); // a recorder of the mandate (the merchant)
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(pay(&mut t, OWNER, "objectClaim", &id, BOND).is_err(), "window closed");
    assert!(call(&mut t, OPERATOR, "autoApprove", &id).is_err(), "objected claims need a human");
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: true }).unwrap();
}

// ---- v3 ----------------------------------------------------------------------------------

fn ccd(t: &T, a: AccountAddress) -> Amount { t.chain.account_balance_available(a).unwrap() }

#[test]
fn operator_files_detected_duplicates_for_the_agent() {
    let mut t = setup();
    issue(&mut t);
    assert!(call(&mut t, STRANGER, "fileClaimFor", &claim(vec![ORDER_A, ORDER_B])).is_err(), "operator only");
    let mut one = claim(vec![ORDER_A]);
    assert!(call(&mut t, OPERATOR, "fileClaimFor", &one).is_err(), "a duplicate needs two orders");
    one.kind = ClaimKind::WrongItem;
    one.orders = vec![ORDER_A, ORDER_B];
    assert!(call(&mut t, OPERATOR, "fileClaimFor", &one).is_err(), "only agent mistakes");
    let id: u64 = call(&mut t, OPERATOR, "fileClaimFor", &claim(vec![ORDER_A, ORDER_B])).unwrap().parse_return_value().unwrap();
    let c: Option<Claim> = view(&t, "claim", &id);
    assert_eq!(c.unwrap().claimant, PAYER, "recorded for the agent payer");
    assert!(call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A, ORDER_B])).is_err(), "the orders are taken");
}

#[test]
fn policy_terms_only_tighten_the_rules() {
    let mut t = setup();
    issue(&mut t);
    let loose = Terms { auto_pay_limit: 100 * EUR, objection_window_ms: 1_000, intent: Some(HashSha2256([5; 32])) };
    assert!(call(&mut t, STRANGER, "setTerms", &SetTerms { policy_id: 0, terms: loose }).is_err(), "operator only");
    call(&mut t, OPERATOR, "setTerms", &SetTerms { policy_id: 0, terms: loose }).unwrap();
    assert!(call(&mut t, OPERATOR, "setTerms", &SetTerms { policy_id: 0, terms: loose }).is_err(), "set once");
    let got: Option<Terms> = view(&t, "terms", &0u64);
    assert_eq!(got, Some(loose));
    // looser terms do not loosen anything: 39 due > 25 published limit, window stays 60 s
    let mut c = claim(vec![ORDER_A, ORDER_B]);
    c.amount = 40 * EUR;
    let id: u64 = call(&mut t, PAYER, "fileClaim", &c).unwrap().parse_return_value().unwrap();
    call(&mut t, OPERATOR, "assessClaim", &AssessParams { claim_id: id, ok: true, reason: HashSha2256([1; 32]) }).unwrap();
    t.chain.tick_block_time(Duration::from_millis(30_000)).unwrap();
    assert!(call(&mut t, OPERATOR, "autoApprove", &id).is_err(), "still inside the published window");
    t.chain.tick_block_time(Duration::from_millis(31_000)).unwrap();
    assert!(call(&mut t, OPERATOR, "autoApprove", &id).is_err(), "above the published limit");
}

#[test]
fn stricter_terms_apply() {
    let mut t = setup();
    issue(&mut t);
    call(&mut t, OPERATOR, "setTerms", &SetTerms { policy_id: 0, terms: Terms { auto_pay_limit: 5 * EUR, objection_window_ms: 120_000, intent: None } }).unwrap();
    let mut c = claim(vec![ORDER_A, ORDER_B]);
    c.amount = 10 * EUR; // due 9: fine under the published 25, not under this policy's 5
    let id: u64 = call(&mut t, PAYER, "fileClaim", &c).unwrap().parse_return_value().unwrap();
    call(&mut t, OPERATOR, "assessClaim", &AssessParams { claim_id: id, ok: true, reason: HashSha2256([1; 32]) }).unwrap();
    t.chain.tick_block_time(Duration::from_millis(121_000)).unwrap();
    assert!(call(&mut t, OPERATOR, "autoApprove", &id).is_err(), "the policy's own limit");
}

#[test]
fn objection_bonds_return_when_upheld_and_go_to_the_operator_when_not() {
    let mut t = setup();
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 24 * EUR);
    let before = ccd(&t, MERCHANT);
    pay(&mut t, MERCHANT, "objectClaim", &id, BOND).unwrap();
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).unwrap();
    assert!(before - ccd(&t, MERCHANT) < Amount::from_micro_ccd(100_000), "bond back (only fees spent)");

    let mut t2 = setup();
    let id2 = assessed_claim(&mut t2, ClaimKind::AgentMistake, 24 * EUR);
    pay(&mut t2, MERCHANT, "objectClaim", &id2, BOND).unwrap();
    let pool = ccd(&t2, POOL);
    call(&mut t2, OPERATOR, "decideClaim", &DecideParams { claim_id: id2, approve: true }).unwrap();
    assert_eq!(ccd(&t2, POOL), pool + BOND, "forfeited to the pool, not the operator");
}

#[test]
fn operator_bond_is_slashed_on_proven_fraud_and_locked_while_claims_are_open() {
    let mut t = setup();
    issue(&mut t);
    pay(&mut t, OWNER, "postBond", &PAYER, Amount::from_ccd(10)).unwrap();
    assert!(pay(&mut t, STRANGER, "postBond", &PAYER, Amount::from_ccd(1)).is_err(), "strangers cannot bond (or grief) an agent");
    let b: Option<Bond> = view(&t, "bondOf", &PAYER);
    assert_eq!(b, Some(Bond { poster: OWNER, amount: Amount::from_ccd(10) }));
    let id: u64 = call(&mut t, PAYER, "fileClaim", &claim(vec![ORDER_A, ORDER_B])).unwrap().parse_return_value().unwrap();
    assert!(call(&mut t, OWNER, "withdrawBond", &PAYER).is_err(), "a claim is open");
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).unwrap();
    assert!(call(&mut t, OWNER, "withdrawBond", &PAYER).is_err(), "rejected recently: may still be fraud");
    let pool = ccd(&t, POOL);
    call(&mut t, OPERATOR, "markFraud", &FraudParams { claim_id: id, disclosure: HashSha2256([6; 32]) }).unwrap();
    assert_eq!(ccd(&t, POOL), pool + Amount::from_ccd(10), "slashed into the pool");
    let gone: Option<Bond> = view(&t, "bondOf", &PAYER);
    assert_eq!(gone, None);
}

#[test]
fn a_claim_the_operator_filed_never_slashes_the_bond() {
    let mut t = setup();
    issue(&mut t);
    pay(&mut t, OWNER, "postBond", &PAYER, Amount::from_ccd(10)).unwrap();
    let id: u64 = call(&mut t, OPERATOR, "fileClaimFor", &claim(vec![ORDER_A, ORDER_B])).unwrap().parse_return_value().unwrap();
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).unwrap();
    call(&mut t, OPERATOR, "markFraud", &FraudParams { claim_id: id, disclosure: HashSha2256([6; 32]) }).unwrap();
    let b: Option<Bond> = view(&t, "bondOf", &PAYER);
    assert!(b.is_some(), "not the agent's filing: no slash");
}

#[test]
fn bond_can_be_withdrawn_when_nothing_is_open() {
    let mut t = setup();
    issue(&mut t);
    pay(&mut t, OWNER, "postBond", &PAYER, Amount::from_ccd(10)).unwrap();
    assert!(call(&mut t, STRANGER, "withdrawBond", &PAYER).is_err(), "poster only");
    assert!(call(&mut t, OWNER, "withdrawBond", &PAYER).is_err(), "locked while it backs live cover");
    t.chain.tick_block_time(Duration::from_millis(50_000)).unwrap(); // the policy ends ...
    assert!(call(&mut t, OWNER, "withdrawBond", &PAYER).is_err(), "... but claims can still be filed for 30 days");
    call(&mut t, OWNER, "cancelPolicy", &0u64).unwrap();
    assert!(call(&mut t, OWNER, "withdrawBond", &PAYER).is_err(), "cancelling does not shorten the lock");
    t.chain.tick_block_time(Duration::from_millis(30 * 86_400_000)).unwrap(); // claims window over
    let before = ccd(&t, OWNER);
    call(&mut t, OWNER, "withdrawBond", &PAYER).unwrap();
    assert!(ccd(&t, OWNER) + Amount::from_micro_ccd(100_000) > before + Amount::from_ccd(10));
}

#[test]
fn payouts_are_capped_by_the_claim_and_an_exhausted_limit_still_closes_claims() {
    let mut t = setup();
    issue(&mut t);
    let approve = |t: &mut T, orders: Vec<HashSha2256>, amount: u64| -> u64 {
        let mut c = claim(orders);
        c.amount = amount;
        let id: u64 = call(t, PAYER, "fileClaim", &c).unwrap().parse_return_value().unwrap();
        call(t, OPERATOR, "assessClaim", &AssessParams { claim_id: id, ok: true, reason: HashSha2256([1; 32]) }).unwrap();
        call(t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: true }).unwrap();
        id
    };
    let pay = |t: &mut T, id: u64, amount: u64| call(t, OPERATOR, "recordPayout", &PayoutParams { claim_id: id, payout_tx: HashSha2256([2; 32]), amount });
    let a = approve(&mut t, vec![ORDER_A], 100 * EUR);
    let b = approve(&mut t, vec![ORDER_B], 24 * EUR);
    assert!(pay(&mut t, b, 25 * EUR).is_err(), "never more than was claimed");
    assert!(pay(&mut t, b, 0).is_err(), "zero only once the limit is used up");
    pay(&mut t, a, 100 * EUR).unwrap();
    pay(&mut t, b, 0).unwrap(); // the limit is used up: the claim closes instead of staying Approved for ever
    let c: Option<Claim> = view(&t, "claim", &b);
    assert!(matches!(c.unwrap().status, ClaimStatus::Paid { .. }));
}

// ---- v4 ----------------------------------------------------------------------------------

#[test]
fn one_objection_per_account_and_each_further_one_costs_twice_as_much() {
    let mut t = setup();
    // a merchant-loss claim: the merchant is the claimant side, the buyer's holder and payer may object
    let id = assessed_claim(&mut t, ClaimKind::MerchantLoss, 2 * EUR);
    assert!(pay(&mut t, MERCHANT, "objectClaim", &id, BOND).is_err(), "v5.1: the claimant side cannot object");
    pay(&mut t, OWNER, "objectClaim", &id, BOND).unwrap();
    assert!(pay(&mut t, OWNER, "objectClaim", &id, BOND * 2).is_err(), "one objection per account");
    let price: Amount = view(&t, "objectionBondFor", &id);
    assert_eq!(price, BOND * 2, "the next objection locks twice the bond");
    assert!(pay(&mut t, PAYER, "objectClaim", &id, BOND).is_err(), "the first bond is no longer enough");
    pay(&mut t, PAYER, "objectClaim", &id, BOND * 2).unwrap();
    let price: Amount = view(&t, "objectionBondFor", &id);
    assert_eq!(price, BOND * 4);
    let pool = ccd(&t, POOL);
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: true }).unwrap();
    assert_eq!(ccd(&t, POOL), pool + BOND * 3, "both failed objections forfeit their bonds");
}

#[test]
fn objectors_take_their_bond_back_if_the_operator_never_decides() {
    let mut t = setup();
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 24 * EUR);
    pay(&mut t, MERCHANT, "objectClaim", &id, BOND).unwrap();
    assert!(call(&mut t, MERCHANT, "reclaimObjectionBond", &id).is_err(), "not before the timeout");
    assert!(call(&mut t, OPERATOR, "assessClaim", &AssessParams { claim_id: id, ok: true, reason: HashSha2256([2; 32]) }).is_err(), "no re-assessment to move the deadline");
    t.chain.tick_block_time(Duration::from_millis(60_000 + OBJECTION_TIMEOUT_MS)).unwrap();
    assert!(call(&mut t, OWNER, "reclaimObjectionBond", &id).is_err(), "only the objector's own bond");
    let before = ccd(&t, MERCHANT);
    call(&mut t, MERCHANT, "reclaimObjectionBond", &id).unwrap();
    assert!(ccd(&t, MERCHANT) + Amount::from_micro_ccd(100_000) > before + BOND, "bond back");
    assert!(call(&mut t, MERCHANT, "reclaimObjectionBond", &id).is_err(), "once");
    assert!(call(&mut t, OPERATOR, "autoApprove", &id).is_err(), "the objection still stands: a human decides");
    let pool = ccd(&t, POOL);
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: true }).unwrap();
    assert_eq!(ccd(&t, POOL), pool, "nothing left to forfeit");
}

// ---- v5: escalation game ------------------------------------------------------------------

/// Gain of `a` between two balances, net of transaction fees (< 0.1 CCD each).
fn near(got: Amount, want: Amount) -> bool { got <= want && want - got < Amount::from_micro_ccd(500_000) }

#[test]
fn escalation_rules_are_published() {
    let t = setup();
    let r: EscalationRules = view(&t, "escalationRules", &());
    assert_eq!(r, EscalationRules { version: 5, base_bond: BOND, multiplier: 2, max_rounds: MAX_ROUNDS, max_moves: MAX_OBJECTIONS as u32, timeout_ms: OBJECTION_TIMEOUT_MS });
}

#[test]
fn an_unanswered_counter_objection_reopens_auto_approval_and_wins_the_objection_bond() {
    let mut t = setup();
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 24 * EUR);
    assert!(pay(&mut t, PAYER, "counterObject", &id, BOND * 2).is_err(), "nothing to answer yet");
    pay(&mut t, MERCHANT, "objectClaim", &id, BOND).unwrap();
    assert!(pay(&mut t, STRANGER, "counterObject", &id, BOND * 2).is_err(), "only whoever may file the claim");
    assert!(pay(&mut t, MERCHANT, "counterObject", &id, BOND * 2).is_err(), "not the objector");
    assert!(pay(&mut t, PAYER, "counterObject", &id, BOND).is_err(), "twice the last bond");
    let price: Amount = view(&t, "objectionBondFor", &id);
    assert_eq!(price, BOND * 2);
    let payer0 = ccd(&t, PAYER);
    pay(&mut t, PAYER, "counterObject", &id, BOND * 2).unwrap();
    assert!(pay(&mut t, OWNER, "counterObject", &id, BOND * 4).is_err(), "no standing objection to answer");
    let d: Option<Dispute> = view(&t, "dispute", &id);
    let d = d.unwrap();
    assert_eq!((d.round, d.moves, d.last_bond, d.standing), (1, 2, BOND * 2, false));
    t.chain.tick_block_time(Duration::from_millis(30_000)).unwrap();
    assert!(call(&mut t, OPERATOR, "autoApprove", &id).is_err(), "the window runs again from the counter");
    t.chain.tick_block_time(Duration::from_millis(31_000)).unwrap();
    let pool = ccd(&t, POOL);
    call(&mut t, OPERATOR, "autoApprove", &id).unwrap();
    assert!(near(ccd(&t, PAYER), payer0 + BOND), "counter bond back plus the objector's bond");
    assert_eq!(ccd(&t, POOL), pool, "nothing to the pool");
}

#[test]
fn the_objector_side_can_re_object_and_wins_the_counter_bond_when_rejected() {
    let mut t = setup();
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 24 * EUR);
    let merchant0 = ccd(&t, MERCHANT);
    pay(&mut t, MERCHANT, "objectClaim", &id, BOND).unwrap();
    pay(&mut t, PAYER, "counterObject", &id, BOND * 2).unwrap();
    assert!(pay(&mut t, PAYER, "objectClaim", &id, BOND * 4).is_err(), "the claimant side cannot object");
    assert!(pay(&mut t, MERCHANT, "objectClaim", &id, BOND * 2).is_err(), "twice the last bond");
    pay(&mut t, MERCHANT, "objectClaim", &id, BOND * 4).unwrap(); // a new round: the same objector again
    assert!(pay(&mut t, MERCHANT, "objectClaim", &id, BOND * 8).is_err(), "once per round");
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(call(&mut t, OPERATOR, "autoApprove", &id).is_err(), "a standing objection needs a human");
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).unwrap();
    assert!(near(ccd(&t, MERCHANT), merchant0 + BOND * 2), "both objection bonds back plus the counter bond");
}

#[test]
fn after_three_rounds_only_a_human_decides_and_the_winner_takes_the_losing_bonds() {
    let mut t = setup();
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 24 * EUR);
    let (merchant0, payer0) = (ccd(&t, MERCHANT), ccd(&t, PAYER));
    let mut bond = BOND;
    for _ in 0..MAX_ROUNDS {
        pay(&mut t, MERCHANT, "objectClaim", &id, bond).unwrap();
        pay(&mut t, PAYER, "counterObject", &id, bond * 2).unwrap();
        bond = bond * 4;
    }
    let d: Option<Dispute> = view(&t, "dispute", &id);
    assert_eq!(d.unwrap().round, MAX_ROUNDS);
    assert!(pay(&mut t, MERCHANT, "objectClaim", &id, bond).is_err(), "the game is over");
    assert!(pay(&mut t, OWNER, "objectClaim", &id, bond).is_err(), "for everyone");
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(call(&mut t, OPERATOR, "autoApprove", &id).is_err(), "a human decides");
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: true }).unwrap();
    // objector locked 1 + 4 + 16, claimant 2 + 8 + 32: the claimant side takes all 63
    assert!(near(ccd(&t, PAYER), payer0 + BOND * 21), "own bonds back plus the objector's");
    assert!(merchant0 - ccd(&t, MERCHANT) >= BOND * 21, "the objector lost its bonds");
}

#[test]
fn both_sides_take_their_bonds_back_if_the_operator_never_decides() {
    let mut t = setup();
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 24 * EUR);
    pay(&mut t, MERCHANT, "objectClaim", &id, BOND).unwrap();
    pay(&mut t, PAYER, "counterObject", &id, BOND * 2).unwrap();
    pay(&mut t, MERCHANT, "objectClaim", &id, BOND * 4).unwrap();
    t.chain.tick_block_time(Duration::from_millis(60_000 + OBJECTION_TIMEOUT_MS)).unwrap();
    let (m, p) = (ccd(&t, MERCHANT), ccd(&t, PAYER));
    call(&mut t, MERCHANT, "reclaimObjectionBond", &id).unwrap();
    call(&mut t, PAYER, "reclaimObjectionBond", &id).unwrap();
    assert!(near(ccd(&t, MERCHANT), m + BOND * 5) && near(ccd(&t, PAYER), p + BOND * 2), "each its own bonds, every round");
    assert!(call(&mut t, PAYER, "reclaimObjectionBond", &id).is_err(), "once");
}

#[test]
fn the_claimant_side_cannot_object_to_its_own_claim() {
    let mut t = setup();
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 2 * EUR);
    assert!(pay(&mut t, PAYER, "objectClaim", &id, BOND).is_err(), "the agent payer filed it");
    assert!(pay(&mut t, OWNER, "objectClaim", &id, BOND).is_err(), "the holder could counter, so cannot object");
    pay(&mut t, MERCHANT, "objectClaim", &id, BOND).unwrap();
}

#[test]
fn the_operator_anchors_the_proof_of_reserves() {
    let mut t = setup();
    let none: Option<ReservesAnchor> = view(&t, "reserves", &());
    assert!(none.is_none());
    let p = AnchorParams { root: HashSha2256([7; 32]), sum: 274 * EUR, leaves: 5 };
    assert!(call(&mut t, STRANGER, "anchorReserves", &p).is_err(), "operator only");
    call(&mut t, OPERATOR, "anchorReserves", &p).unwrap();
    let a: Option<ReservesAnchor> = view(&t, "reserves", &());
    let a = a.unwrap();
    assert_eq!((a.root, a.sum, a.leaves), (HashSha2256([7; 32]), 274 * EUR, 5));
}

// ---- v6: parametric claims anyone can file, checked by the contract against kuasa-registry v2 receipts ----

/// Serialised exactly like kuasa-registry v2's ReceiptParams.
#[derive(concordium_std::Serial)]
struct RegistryReceipt {
    key: MandateKey,
    order: HashSha2256,
    payment_tx: HashSha2256,
    amount: u64,
}

const KEEPER: AccountAddress = STRANGER;

fn record(t: &mut T, order: u8, payment: u8, amount: u64) {
    let reg = t.registry;
    upd(&mut t.chain, reg, MERCHANT, "kuasa.recordReceipt", &RegistryReceipt { key: MandateKey { owner: OWNER, id: MANDATE_ID }, order: HashSha2256([order; 32]), payment_tx: HashSha2256([payment; 32]), amount }).unwrap();
}

/// A 15-minute policy, two receipts of 3 EUDemo for the same mandate, one minute apart.
fn parametric_setup() -> T {
    let mut t = setup();
    let mut p = policy_params();
    p.valid_until = Timestamp::from_timestamp_millis(900_000);
    call(&mut t, OPERATOR, "issuePolicy", &p).unwrap();
    call(&mut t, OPERATOR, "setMerchant", &SetMerchant { account: MERCHANT, listed: true }).unwrap();
    record(&mut t, 40, 50, 3 * EUR);
    t.chain.tick_block_time(Duration::from_millis(60_000)).unwrap();
    record(&mut t, 41, 51, 3 * EUR);
    t
}

fn file_parametric(t: &mut T, from: AccountAddress, a: u8, b: u8) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    call(t, from, "fileParametric", &FileParametric { policy_id: 0, order_a: HashSha2256([a; 32]), order_b: HashSha2256([b; 32]) })
}

fn status(t: &T, id: u64) -> ClaimStatus {
    let c: Option<Claim> = view(t, "claim", &id);
    c.unwrap().status
}

#[test]
fn v6_anyone_files_a_duplicate_the_contract_checks_and_approves_it_and_pays_the_keeper() {
    let mut t = parametric_setup();
    call(&mut t, OPERATOR, "setBounty", &Amount::from_ccd(2)).unwrap();
    pay(&mut t, POOL, "fundBounty", &(), Amount::from_ccd(5)).unwrap();
    let id: u64 = file_parametric(&mut t, KEEPER, 40, 41).unwrap().parse_return_value().unwrap();
    let c: Option<Claim> = view(&t, "claim", &id);
    let c = c.unwrap();
    assert_eq!((c.claimant, c.amount, c.kind, c.orders.len()), (PAYER, 3 * EUR, ClaimKind::AgentMistake, 2), "filed for the agent payer, at the receipt amount");
    assert!(matches!(c.status, ClaimStatus::Assessed { ok: true, .. }), "assessed by the contract itself");
    assert!(file_parametric(&mut t, KEEPER, 41, 40).is_err(), "the same orders back one claim only");
    assert!(call(&mut t, KEEPER, "finalizeParametric", &id).is_err(), "not before the objection window ends");

    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).is_err(), "no operator veto after the window");
    let before = t.chain.account_balance_available(KEEPER).unwrap();
    call(&mut t, PAYER, "finalizeParametric", &id).unwrap(); // anyone may finalize; the bounty goes to whoever filed
    assert_eq!(status(&t, id), ClaimStatus::Approved);
    assert_eq!(t.chain.account_balance_available(KEEPER).unwrap(), before + Amount::from_ccd(2), "keeper bounty paid");
    let b: Bounty = view(&t, "bounty", &());
    assert_eq!(b, Bounty { per_claim: Amount::from_ccd(2), pool: Amount::from_ccd(3) });
    assert!(call(&mut t, KEEPER, "finalizeParametric", &id).is_err(), "approved once");

    // the insurer still sends the money and records it, as for any approved claim
    call(&mut t, OPERATOR, "recordPayout", &PayoutParams { claim_id: id, payout_tx: HashSha2256([60; 32]), amount: 2 * EUR }).unwrap();
    assert!(matches!(status(&t, id), ClaimStatus::Paid { .. }));
}

#[test]
fn v6_the_operator_can_veto_a_parametric_claim_only_inside_its_window() {
    let mut t = parametric_setup();
    let id: u64 = file_parametric(&mut t, KEEPER, 40, 41).unwrap().parse_return_value().unwrap();
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).unwrap();
    assert_eq!(status(&t, id), ClaimStatus::Rejected);
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(call(&mut t, KEEPER, "finalizeParametric", &id).is_err(), "a vetoed claim is not approved");
    assert!(file_parametric(&mut t, KEEPER, 40, 41).is_err(), "nor filed again to re-open the window");
    // nor through a second policy on the same mandate
    let mut p = policy_params();
    p.valid_until = Timestamp::from_timestamp_millis(900_000);
    let second: u64 = call(&mut t, OPERATOR, "issuePolicy", &p).unwrap().parse_return_value().unwrap();
    assert!(call(&mut t, KEEPER, "fileParametric", &FileParametric { policy_id: second, order_a: HashSha2256([40; 32]), order_b: HashSha2256([41; 32]) }).is_err(), "a pair is claimed once per mandate");
}

#[test]
fn v6_receipts_that_are_not_one_order_paid_twice_are_refused() {
    let mut t = parametric_setup();
    record(&mut t, 42, 52, 4 * EUR);
    assert!(file_parametric(&mut t, KEEPER, 40, 42).is_err(), "different amounts");
    assert!(file_parametric(&mut t, KEEPER, 40, 40).is_err(), "one order is not a pair");
    record(&mut t, 43, 50, 3 * EUR);
    assert!(file_parametric(&mut t, KEEPER, 40, 43).is_err(), "the same payment recorded twice is not two payments");
    assert!(file_parametric(&mut t, KEEPER, 40, 99).is_err(), "an order nobody recorded");
    t.chain.tick_block_time(Duration::from_millis(11 * 60_000)).unwrap();
    record(&mut t, 44, 54, 3 * EUR);
    assert!(file_parametric(&mut t, KEEPER, 40, 44).is_err(), "more than ten minutes apart");
    t.chain.tick_block_time(Duration::from_millis(200_000)).unwrap(); // the 15-minute policy has ended (the mandate has not)
    record(&mut t, 45, 55, 3 * EUR);
    assert!(file_parametric(&mut t, KEEPER, 44, 45).is_err(), "a receipt outside the policy period");
    assert!(file_parametric(&mut t, KEEPER, 40, 41).is_ok(), "the real pair still files");
}

#[test]
fn v6_only_listed_merchants_count_and_never_the_holder_or_the_agent() {
    let mut t = parametric_setup();
    call(&mut t, OPERATOR, "setMerchant", &SetMerchant { account: MERCHANT, listed: false }).unwrap();
    assert!(file_parametric(&mut t, KEEPER, 40, 41).is_err(), "receipts from a merchant the operator has not listed");
    assert!(call(&mut t, STRANGER, "setMerchant", &SetMerchant { account: MERCHANT, listed: true }).is_err(), "only the operator lists merchants");

    // a holder who names itself recorder of its own mandate cannot write receipts that pay it, even if listed
    let reg = t.registry;
    let own = RegistryIssue { id: HashSha2256([8; 32]), payer: PAYER, agent_registry: ContractAddress::new(12802, 0), agent_token: "ee04".into(),
        uri: "https://k.example/m2".into(), max_total: 150 * EUR, valid_until: Timestamp::from_timestamp_millis(1_000_000), recorders: vec![OWNER] };
    upd(&mut t.chain, reg, OWNER, "kuasa.issue", &own).unwrap();
    let mut p = policy_params();
    p.mandate = MandateKey { owner: OWNER, id: HashSha2256([8; 32]) };
    p.valid_until = Timestamp::from_timestamp_millis(900_000);
    let pid: u64 = call(&mut t, OPERATOR, "issuePolicy", &p).unwrap().parse_return_value().unwrap();
    call(&mut t, OPERATOR, "setMerchant", &SetMerchant { account: OWNER, listed: true }).unwrap();
    for (o, pay) in [(70u8, 71u8), (72, 73)] {
        upd(&mut t.chain, reg, OWNER, "kuasa.recordReceipt", &RegistryReceipt { key: p.mandate, order: HashSha2256([o; 32]), payment_tx: HashSha2256([pay; 32]), amount: 3 * EUR }).unwrap();
    }
    assert!(call(&mut t, KEEPER, "fileParametric", &FileParametric { policy_id: pid, order_a: HashSha2256([70; 32]), order_b: HashSha2256([72; 32]) }).is_err(), "the holder as its own merchant");
}

#[test]
fn v6_parametric_claims_skip_assess_and_auto_approve_and_big_ones_wait_for_a_human() {
    let mut t = parametric_setup();
    call(&mut t, OPERATOR, "setBounty", &Amount::from_ccd(1)).unwrap();
    pay(&mut t, POOL, "fundBounty", &(), Amount::from_ccd(5)).unwrap();
    let id: u64 = file_parametric(&mut t, KEEPER, 40, 41).unwrap().parse_return_value().unwrap();
    assert!(call(&mut t, OPERATOR, "assessClaim", &AssessParams { claim_id: id, ok: false, reason: HashSha2256([0; 32]) }).is_err(), "no re-assessment that would move the window");
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(call(&mut t, OPERATOR, "autoApprove", &id).is_err(), "no approval that skips the keeper's bounty");
    call(&mut t, KEEPER, "finalizeParametric", &id).unwrap();

    // 30 EUDemo twice: above the 25 EUDemo auto-pay limit, so the contract does not approve it on its own
    record(&mut t, 50, 60, 30 * EUR);
    record(&mut t, 51, 61, 30 * EUR);
    let big: u64 = file_parametric(&mut t, KEEPER, 50, 51).unwrap().parse_return_value().unwrap();
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(call(&mut t, KEEPER, "finalizeParametric", &big).is_err(), "over the auto-pay limit");
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: big, approve: true }).unwrap();
    assert_eq!(status(&t, big), ClaimStatus::Approved, "a human approves it");
}

// ---- v7: oracle-triggered claims and the DVM escalation ----

const ORACLE: AccountAddress = AccountAddress([30; 32]);
const V1: AccountAddress = AccountAddress([20; 32]);
const V2: AccountAddress = AccountAddress([21; 32]);
const V3: AccountAddress = AccountAddress([22; 32]);

fn h(s: &str) -> HashSha2256 {
    let mut b = [0u8; 32];
    for i in 0..32 { b[i] = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap(); }
    HashSha2256(b)
}

fn oracle_setup() -> T {
    let mut t = setup();
    t.chain.create_account(Account::new(ORACLE, Amount::from_ccd(1_000)));
    let mut p = policy_params();
    p.valid_until = Timestamp::from_timestamp_millis(900_000);
    call(&mut t, OPERATOR, "issuePolicy", &p).unwrap();
    call(&mut t, OPERATOR, "setOracle", &SetOracle { account: ORACLE, listed: true }).unwrap();
    t
}

fn file_oracle(t: &mut T, from: AccountAddress, event: u8, at: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    call(t, from, "fileOracle", &FileOracle { policy_id: 0, amount: 4 * EUR, event: HashSha2256([event; 32]), at: Timestamp::from_timestamp_millis(at), evidence: HashSha2256([61; 32]) })
}

#[test]
fn v7_a_listed_oracle_files_the_contract_assesses_and_anyone_finalizes_without_a_bounty() {
    let mut t = oracle_setup();
    call(&mut t, OPERATOR, "setBounty", &Amount::from_ccd(1)).unwrap();
    pay(&mut t, STRANGER, "fundBounty", &(), Amount::from_ccd(5)).unwrap();
    let id: u64 = file_oracle(&mut t, ORACLE, 70, 1_000).unwrap().parse_return_value().unwrap();
    assert_eq!(status(&t, id), ClaimStatus::Assessed { ok: true, reason: HashSha2256(ORACLE_REASON) });
    let c: Option<Claim> = view(&t, "claim", &id);
    assert_eq!(c.unwrap().claimant, PAYER, "paid to the agent, never the oracle");
    assert!(file_oracle(&mut t, ORACLE, 70, 1_000).is_err(), "one claim per mandate and event");
    assert!(call(&mut t, STRANGER, "finalizeParametric", &id).is_err(), "not inside the window");
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    let oracle0 = ccd(&t, ORACLE);
    call(&mut t, STRANGER, "finalizeParametric", &id).unwrap();
    assert_eq!(status(&t, id), ClaimStatus::Approved);
    assert!(ccd(&t, ORACLE) <= oracle0, "an oracle earns no bounty for its own filings");
}

#[test]
fn v7_only_a_listed_oracle_outside_the_policy_files_and_only_for_events_inside_it() {
    let mut t = oracle_setup();
    assert!(file_oracle(&mut t, STRANGER, 70, 1_000).is_err(), "not listed");
    assert!(call(&mut t, OPERATOR, "setOracle", &SetOracle { account: OPERATOR, listed: true }).is_err(), "the operator cannot be one");
    assert!(call(&mut t, STRANGER, "setOracle", &SetOracle { account: STRANGER, listed: true }).is_err(), "operator only");
    call(&mut t, OPERATOR, "setOracle", &SetOracle { account: PAYER, listed: true }).unwrap();
    assert!(file_oracle(&mut t, PAYER, 70, 1_000).is_err(), "the agent cannot attest its own loss");
    assert!(file_oracle(&mut t, ORACLE, 70, 2_000_000).is_err(), "an event after the policy (and in the future)");
    call(&mut t, OPERATOR, "setOracle", &SetOracle { account: ORACLE, listed: false }).unwrap();
    assert!(file_oracle(&mut t, ORACLE, 70, 1_000).is_err(), "delisted");
}

#[test]
fn v7_the_operator_vetoes_an_oracle_claim_only_inside_its_window() {
    let mut t = oracle_setup();
    let id: u64 = file_oracle(&mut t, ORACLE, 70, 1_000).unwrap().parse_return_value().unwrap();
    assert!(call(&mut t, OPERATOR, "assessClaim", &AssessParams { claim_id: id, ok: false, reason: HashSha2256([1; 32]) }).is_err(), "decided by the contract");
    let late: u64 = file_oracle(&mut t, ORACLE, 71, 1_000).unwrap().parse_return_value().unwrap();
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).unwrap();
    assert_eq!(status(&t, id), ClaimStatus::Rejected);
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: late, approve: false }).is_err(), "window closed");
}

/// A claim whose escalation game ended (three rounds), and the anchored reserves of three providers: V1 60, V2 30, V3 10.
/// Root and proofs come from packages/insurer/src/reserves.ts (the same tree the service anchors).
fn vote_setup() -> (T, u64) {
    let mut t = setup();
    for a in [V1, V2, V3] { t.chain.create_account(Account::new(a, Amount::from_ccd(1_000))); }
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 24 * EUR);
    let mut bond = BOND;
    for _ in 0..MAX_ROUNDS {
        pay(&mut t, MERCHANT, "objectClaim", &id, bond).unwrap();
        pay(&mut t, PAYER, "counterObject", &id, bond * 2).unwrap();
        bond = bond * 4;
    }
    call(&mut t, OPERATOR, "anchorReserves", &AnchorParams { root: h("d9b50ff0f6d2febb4a8cbc52a8f03ef2a30c402c26f359edb71a2070711b7eec"), sum: 100 * EUR, leaves: 3 }).unwrap();
    call(&mut t, OPERATOR, "setVoteRules", &VoteRules { commit_ms: 60_000, reveal_ms: 60_000, quorum_bps: 5_000 }).unwrap();
    (t, id)
}

fn path(steps: &[(&str, u64, bool)]) -> Vec<ProofStep> {
    steps.iter().map(|(hh, s, l)| ProofStep { hash: h(hh), sum: *s, left: *l }).collect()
}

fn proof_of(v: AccountAddress) -> (u64, Vec<ProofStep>) {
    match v.0[0] {
        20 => (60 * EUR, path(&[("ce163e79675c86f7f75ce057b4c7e8e9b69d5668e5da19f26507525c6c49eeac", 30 * EUR, false), ("afa978721a3cd6f826f737a8b5ee06b5c51db90c137e2639e34eea31f7b990ea", 10 * EUR, false)])),
        21 => (30 * EUR, path(&[("3efc776570af39d276f783335d4c48a68b872f06f985cc9ca76f18d1314b459f", 60 * EUR, true), ("afa978721a3cd6f826f737a8b5ee06b5c51db90c137e2639e34eea31f7b990ea", 10 * EUR, false)])),
        _ => (10 * EUR, path(&[("171ef37a384981b4055e63e9f7eb390eeaaaae530528e519bea790c575e03ddd", 90 * EUR, true)])),
    }
}

/// sha256(approve ‖ salt [9; 32] ‖ account), from the same TypeScript run
fn commitment(v: AccountAddress, approve: bool) -> HashSha2256 {
    h(match (v.0[0], approve) {
        (20, false) => "03201989b2c48c1537880674c14fbdec3bd6dd378aca804842a7072e5bf94387",
        (20, true) => "f0d466a4d96e5a5e9402decb2d175e82e3d7553e86dd280178c8c1808408eb42",
        (21, false) => "7fd41345732d613d9857677b617deb6c0bb7e95d579cf44f90e3c4d084224880",
        (21, true) => "71bb4b163a3eed5dc7113e8f7056b4370787a422eda6291e995ded7fb28ec988",
        (22, false) => "f99988f01b82e332e48c1e1cb46dfd753793ce9fe876598d1c66558631c3a715",
        _ => "7227e6ba6836daca9d3b21260aa718e8b5309551422b9beeb19fc825a4b5275c",
    })
}

fn reveal(t: &mut T, v: AccountAddress, id: u64, approve: bool) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let (balance, path) = proof_of(v);
    call(t, v, "revealVote", &RevealVote { claim_id: id, approve, salt: HashSha2256([9; 32]), balance, path })
}

#[test]
fn v7_stakers_decide_a_dispute_the_escalation_game_could_not_end() {
    let (mut t, id) = vote_setup();
    assert!(call(&mut t, STRANGER, "startVote", &id).is_ok(), "anyone opens it once the game ended");
    assert!(call(&mut t, STRANGER, "startVote", &id).is_err(), "once");
    assert!(call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).is_err(), "not while the stakers vote");
    for party in [OPERATOR, POOL, PAYER, OWNER, MERCHANT] {
        assert!(call(&mut t, party, "commitVote", &CommitVote { claim_id: id, commitment: HashSha2256([0; 32]) }).is_err(), "parties do not vote");
    }
    call(&mut t, V1, "commitVote", &CommitVote { claim_id: id, commitment: commitment(V1, true) }).unwrap();
    call(&mut t, V2, "commitVote", &CommitVote { claim_id: id, commitment: commitment(V2, false) }).unwrap();
    call(&mut t, V3, "commitVote", &CommitVote { claim_id: id, commitment: commitment(V3, false) }).unwrap();
    assert!(reveal(&mut t, V1, id, true).is_err(), "no reveal while commits are open");
    t.chain.tick_block_time(Duration::from_millis(60_000)).unwrap();
    assert!(call(&mut t, V3, "commitVote", &CommitVote { claim_id: id, commitment: commitment(V3, true) }).is_err(), "commits closed");
    assert!(reveal(&mut t, V2, id, true).is_err(), "the reveal must match the commitment");
    let (_, p3) = proof_of(V3);
    assert!(call(&mut t, V3, "revealVote", &RevealVote { claim_id: id, approve: false, salt: HashSha2256([9; 32]), balance: 50 * EUR, path: p3 }).is_err(), "a balance the root does not hold");
    assert!(call(&mut t, V3, "revealVote", &RevealVote { claim_id: id, approve: false, salt: HashSha2256([9; 32]), balance: 60 * EUR, path: proof_of(V1).1 }).is_err(), "another provider's leaf");
    reveal(&mut t, V1, id, true).unwrap();
    reveal(&mut t, V2, id, false).unwrap();
    assert!(reveal(&mut t, V2, id, false).is_err(), "once");
    assert!(call(&mut t, STRANGER, "resolveVote", &id).is_err(), "reveal still open");
    t.chain.tick_block_time(Duration::from_millis(60_000)).unwrap();
    call(&mut t, STRANGER, "resolveVote", &id).unwrap();
    let v: Option<Vote> = view(&t, "vote", &id);
    let v = v.unwrap();
    assert_eq!((v.yes, v.no, v.decided), (60 * EUR, 30 * EUR, true), "V3 never revealed: 90% turned out");
    assert_eq!(status(&t, id), ClaimStatus::Approved, "60 of stake against 30");
    assert!(call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).is_err(), "decided");
}

#[test]
fn v7_a_vote_without_quorum_goes_back_to_a_human() {
    let (mut t, id) = vote_setup();
    call(&mut t, STRANGER, "startVote", &id).unwrap();
    call(&mut t, V3, "commitVote", &CommitVote { claim_id: id, commitment: commitment(V3, false) }).unwrap();
    t.chain.tick_block_time(Duration::from_millis(60_000)).unwrap();
    reveal(&mut t, V3, id, false).unwrap();
    t.chain.tick_block_time(Duration::from_millis(60_000)).unwrap();
    call(&mut t, STRANGER, "resolveVote", &id).unwrap();
    assert!(matches!(status(&t, id), ClaimStatus::Assessed { .. }), "10% is under the 50% quorum: undecided");
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).unwrap();
    assert_eq!(status(&t, id), ClaimStatus::Rejected);
}

#[test]
fn v7_a_vote_needs_an_ended_game_and_an_anchored_root() {
    let mut t = setup();
    for a in [V1, V2, V3] { t.chain.create_account(Account::new(a, Amount::from_ccd(1_000))); }
    let id = assessed_claim(&mut t, ClaimKind::AgentMistake, 24 * EUR);
    pay(&mut t, MERCHANT, "objectClaim", &id, BOND).unwrap();
    assert!(call(&mut t, STRANGER, "startVote", &id).is_err(), "the game is still running");
    let mut bond = BOND * 2;
    for r in 0..MAX_ROUNDS {
        pay(&mut t, PAYER, "counterObject", &id, bond).unwrap();
        bond = bond * 2;
        if r + 1 < MAX_ROUNDS { pay(&mut t, MERCHANT, "objectClaim", &id, bond).unwrap(); bond = bond * 2; }
    }
    assert!(call(&mut t, STRANGER, "startVote", &id).is_err(), "no reserves root to weigh votes with");
    assert!(call(&mut t, OPERATOR, "setVoteRules", &VoteRules { commit_ms: 1, reveal_ms: 60_000, quorum_bps: 5_000 }).is_err(), "bounded");
    assert!(call(&mut t, OPERATOR, "setVoteRules", &VoteRules { commit_ms: 60_000, reveal_ms: 60_000, quorum_bps: 10 }).is_err(), "bounded");
}

// ---- v8 ----

const ORACLE_2: AccountAddress = AccountAddress([31; 32]);
const ORACLE_3: AccountAddress = AccountAddress([32; 32]);

#[test]
fn v8_with_a_threshold_an_oracle_claim_waits_for_k_oracles_that_agree() {
    let mut t = oracle_setup();
    for o in [ORACLE_2, ORACLE_3] {
        t.chain.create_account(Account::new(o, Amount::from_ccd(1_000)));
        call(&mut t, OPERATOR, "setOracle", &SetOracle { account: o, listed: true }).unwrap();
    }
    assert!(call(&mut t, STRANGER, "configure", &Configure::OracleThreshold(2)).is_err(), "operator only");
    assert!(call(&mut t, OPERATOR, "configure", &Configure::OracleThreshold(0)).is_err());
    call(&mut t, OPERATOR, "configure", &Configure::OracleThreshold(2)).unwrap();
    let first: u64 = file_oracle(&mut t, ORACLE, 70, 1_000).unwrap().parse_return_value().unwrap();
    assert_eq!(first, u64::MAX, "one oracle is not enough");
    assert!(file_oracle(&mut t, ORACLE, 70, 1_000).is_err(), "the same oracle twice does not count twice");
    // a second oracle with other terms (another time) does not add up, and does not block the honest terms either
    let other: u64 = call(&mut t, ORACLE_2, "fileOracle", &FileOracle { policy_id: 0, amount: 5 * EUR, event: HashSha2256([70; 32]), at: Timestamp::from_timestamp_millis(1_000), evidence: HashSha2256([61; 32]) }).unwrap().parse_return_value().unwrap();
    assert_eq!(other, u64::MAX);
    let id: u64 = file_oracle(&mut t, ORACLE_3, 70, 1_000).unwrap().parse_return_value().unwrap();
    assert_ne!(id, u64::MAX);
    assert_eq!(status(&t, id), ClaimStatus::Assessed { ok: true, reason: HashSha2256(ORACLE_REASON) });
    assert!(file_oracle(&mut t, ORACLE_2, 70, 1_000).is_err(), "filed once: the event is claimed");
}

fn wi_key() -> ed25519_dalek::SigningKey { ed25519_dalek::SigningKey::from_bytes(&[42; 32]) }
fn sku_note(tag: &[u8], order: u8, sku: u8, key: &ed25519_dalek::SigningKey) -> SkuNote {
    use ed25519_dalek::Signer as _;
    let msg = sku_message(tag, &HashSha2256([order; 32]), &HashSha2256([sku; 32]));
    SkuNote { sku: HashSha2256([sku; 32]), signature: concordium_std::SignatureEd25519(key.sign(&msg).to_bytes()) }
}
fn wi_setup() -> T {
    let mut t = parametric_setup();
    let pk = concordium_std::PublicKeyEd25519(wi_key().verifying_key().to_bytes());
    assert!(call(&mut t, STRANGER, "configure", &Configure::MerchantKey(SetMerchantKey { merchant: MERCHANT, key: pk })).is_err(), "operator only");
    call(&mut t, OPERATOR, "configure", &Configure::MerchantKey(SetMerchantKey { merchant: MERCHANT, key: pk })).unwrap();
    t
}
fn file_wi(t: &mut T, from: AccountAddress, order: u8, cart: SkuNote, delivery: SkuNote) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    call(t, from, "fileWrongItem", &FileWrongItem { policy_id: 0, order: HashSha2256([order; 32]), cart, delivery })
}

#[test]
fn v8_anyone_files_a_wrong_item_the_contract_checks_both_shop_signatures_and_anyone_finalizes() {
    let mut t = wi_setup();
    let k = wi_key();
    let id: u64 = file_wi(&mut t, STRANGER, 40, sku_note(b"kuasa-cart:v1", 40, 1, &k), sku_note(b"kuasa-delivery:v1", 40, 2, &k)).unwrap().parse_return_value().unwrap();
    assert_eq!(status(&t, id), ClaimStatus::Assessed { ok: true, reason: HashSha2256(WRONG_ITEM_REASON) });
    let c: Option<Claim> = view(&t, "claim", &id);
    let c = c.unwrap();
    assert_eq!((c.claimant, c.kind, c.amount), (PAYER, ClaimKind::WrongItem, 3 * EUR), "for the agent, the receipt's amount");
    assert!(file_wi(&mut t, STRANGER, 40, sku_note(b"kuasa-cart:v1", 40, 1, &k), sku_note(b"kuasa-delivery:v1", 40, 2, &k)).is_err(), "once per order");
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    call(&mut t, STRANGER, "finalizeParametric", &id).unwrap();
    assert_eq!(status(&t, id), ClaimStatus::Approved);
}

#[test]
fn v8_a_wrong_item_claim_needs_the_shops_own_signatures_on_different_skus_for_a_real_receipt() {
    let mut t = wi_setup();
    let k = wi_key();
    let other = ed25519_dalek::SigningKey::from_bytes(&[43; 32]);
    // the same sku shipped as agreed: no wrong item
    assert!(file_wi(&mut t, STRANGER, 40, sku_note(b"kuasa-cart:v1", 40, 1, &k), sku_note(b"kuasa-delivery:v1", 40, 1, &k)).is_err());
    // signed by someone else
    assert!(file_wi(&mut t, STRANGER, 40, sku_note(b"kuasa-cart:v1", 40, 1, &other), sku_note(b"kuasa-delivery:v1", 40, 2, &other)).is_err());
    // a cart signature replayed as a delivery (the tag is signed too)
    assert!(file_wi(&mut t, STRANGER, 40, sku_note(b"kuasa-cart:v1", 40, 1, &k), sku_note(b"kuasa-cart:v1", 40, 2, &k)).is_err());
    // notes for another order
    assert!(file_wi(&mut t, STRANGER, 40, sku_note(b"kuasa-cart:v1", 41, 1, &k), sku_note(b"kuasa-delivery:v1", 41, 2, &k)).is_err());
    // no receipt for this order
    assert!(file_wi(&mut t, STRANGER, 99, sku_note(b"kuasa-cart:v1", 99, 1, &k), sku_note(b"kuasa-delivery:v1", 99, 2, &k)).is_err());
    // a listed recorder without a key cannot be checked
    let mut t2 = parametric_setup();
    assert!(file_wi(&mut t2, STRANGER, 40, sku_note(b"kuasa-cart:v1", 40, 1, &k), sku_note(b"kuasa-delivery:v1", 40, 2, &k)).is_err());
}

#[test]
fn v8_the_operator_holds_a_parametric_claim_for_a_human_by_objecting() {
    let mut t = parametric_setup();
    let id: u64 = file_parametric(&mut t, STRANGER, 40, 41).unwrap().parse_return_value().unwrap();
    let bond: Amount = view(&t, "objectionBondFor", &id);
    pay(&mut t, OPERATOR, "objectClaim", &id, bond).unwrap();
    t.chain.tick_block_time(Duration::from_millis(61_000)).unwrap();
    assert!(call(&mut t, STRANGER, "finalizeParametric", &id).is_err(), "held: nobody can finalize it");
    assert!(matches!(status(&t, id), ClaimStatus::Assessed { ok: true, .. }), "held, not vetoed");
}

#[test]
fn v8_1_an_operator_that_objected_cannot_judge_the_claim_once_it_was_countered() {
    let mut t = parametric_setup();
    let id: u64 = file_parametric(&mut t, STRANGER, 40, 41).unwrap().parse_return_value().unwrap();
    let bond: Amount = view(&t, "objectionBondFor", &id);
    pay(&mut t, OPERATOR, "objectClaim", &id, bond).unwrap();
    let counter: Amount = view(&t, "objectionBondFor", &id);
    pay(&mut t, PAYER, "counterObject", &id, counter).unwrap();
    assert!(call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: false }).is_err(), "a party cannot take the counter bond as judge");
    call(&mut t, OPERATOR, "decideClaim", &DecideParams { claim_id: id, approve: true }).unwrap(); // v8.2: but it can give in
    assert_eq!(status(&t, id), ClaimStatus::Approved);
}
