//! # Kuasa Cover
//!
//! Insurance books for AI agent commerce. Policies cover an agent that shops under a Kuasa
//! mandate; claims are filed against on-chain evidence and paid only after a human approves.
//!
//! The pool itself is not held here: smart contracts cannot hold Protocol-Level Tokens yet, so
//! the EUDemo pool is an insurer treasury account and this contract keeps the books. Once
//! Protocol-Level Locks: Enhanced ship, the pool moves into a lock whose release is authorised
//! by `claimsAuthorized` below.
//!
//! v3 adds: claims the operator files on the agent's behalf (parametric duplicate detection),
//! per-policy terms that can only tighten the published rules, bonded objections (CCD), and an
//! agent operator bond that is slashed when fraud is proven. Policy and Claim layouts are unchanged.
//!
//! v4 (review follow-up): one objection per account per claim; each further objection on a claim locks
//! twice the bond of the one before, at most 8 (`objectionBondFor` gives the price); objectors take their
//! bond back if the operator leaves an objected claim undecided 14 days past its window; a payout is
//! capped by the claim; an exhausted limit still closes approved claims; only agent-side fraud costs the bond.
//!
//! v5: an escalation game on objections (UMA-style). After an objection the claimant side (whoever may file
//! the claim) can `counterObject`, locking twice the last bond; that answers the objection and re-opens the
//! objection window, so an unanswered counter lets the claim be approved automatically again. The objector
//! side can re-object (twice the last bond again). After `MAX_ROUNDS` counters only a human decides. When the
//! claim is decided, the winning side takes its bonds back plus the losing side's bonds, pro rata; with no
//! bond on the winning side, the losing bonds go to the pool as before. `escalationRules` and `dispute` show it.
//!
//! v8: two more claims without the operator. `fileWrongItem`: anyone files a wrong-item claim (WI10) with the shop's
//! two Ed25519 signatures, on the cart it agreed to (`kuasa-cart:v1` ‖ order ‖ sku) and on the delivery it made
//! (`kuasa-delivery:v1` ‖ order ‖ sku), under the key the operator listed for that recorder (`configure`); the
//! contract reads the receipt, checks both signatures and assesses it when the skus differ. And a threshold (`configure`):
//! with k > 1, an oracle claim is filed only once k different listed oracles attested the same event, policy, amount,
//! time and attestation hash (`fileOracle` returns u64::MAX while the attestation is still short of k). The
//! operator sets both with `configure`; `isMerchant` is gone (a module has a limited number of exports).
//!
//! v8 fix: the operator may object (`objectClaim`), so it can hold a parametric claim for a human instead of vetoing it.
//! v8.2: it may still approve such a claim (only rejecting is barred), so a countered claim above the automatic limit
//! can always end.
//! v8.1: an operator that objected cannot reject the claim once the claimant side countered (the vote decides), and
//! oracle attestations wait per set of terms, so a listed oracle with other terms cannot block the honest ones.
//!
//! v6: claims without the operator. With kuasa-registry v2, which keeps every receipt in state, anyone can file a
//! duplicate-payment claim (`fileParametric`): the contract reads both receipts and checks the rule itself (same
//! mandate as the policy, same recorder, same amount, different payments, at most `DUPLICATE_WINDOW_MS` apart,
//! both inside the policy period). The claim is assessed at once and its objection window starts; the operator
//! can still veto it, but only inside that window (`decideClaim`), and after it anyone can `finalizeParametric`
//! it into Approved. The payout stays the insurer's to send (a contract cannot hold the PLT): an approved claim
//! left unpaid is what kuasa-market slashes the insurer's bond for. Whoever filed it first is paid the keeper
//! bounty, in CCD, from a pool anyone can fund (`fundBounty`), when the claim is approved.
//! Receipts count only from merchants the operator listed (`setMerchant`), never from the policy holder or the agent
//! itself (a mandate's owner chooses its recorders, so it could otherwise write its own receipts); a claim above the
//! auto-pay limit still needs a human approval. Parametric claims never go through `assessClaim` or `autoApprove`.
//!
//! v7: two more ways a claim is decided without the operator.
//! - Oracle trigger (Etherisc-style parametric cover): an account the operator listed as an oracle (`setOracle`; never
//!   the operator, a policy holder or the agent) files a claim for an event it attests (`fileOracle`), for example a
//!   payment that reached the chain while the seller refused it. The contract assesses it at once with the oracle
//!   reason; from there it is a parametric claim: same objection window, same veto inside it only, `finalizeParametric`
//!   by anyone after it. One claim per (mandate, event); no keeper bounty for an oracle's own filings.
//! - DVM escalation (UMA-style): a dispute that reached `MAX_ROUNDS` counters (or `MAX_OBJECTIONS` moves) is no longer
//!   left to a human at the insurer. Anyone opens a vote (`startVote`) that snapshots the anchored reserves root;
//!   capital providers commit (`commitVote`, sha256 of choice, salt and account) and reveal (`revealVote`) with their
//!   Merkle-sum inclusion proof, so each vote weighs the provider's own capital, proven against the root on-chain.
//!   Parties to the claim (operator, the pool that pays it, claimant, holder, agent, bonded objectors and counters) cannot vote.
//!   `resolveVote` after the reveal decides the claim by stake majority when the quorum of the snapshot total voted;
//!   without quorum the claim goes back to a human. While a vote is open the operator cannot decide the claim.
#![cfg_attr(target_arch = "wasm32", no_std)]

use concordium_std::*;

/// Mirror of the kuasa registry key (same layout; that crate is not linked in on purpose).
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct MandateKey {
    pub owner: AccountAddress,
    pub id: HashSha2256,
}

/// v6: mirror of kuasa-registry v2's `ReceiptRecord` (field order must match exactly).
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct ReceiptRecord {
    pub key: MandateKey,
    pub payment_tx: HashSha2256,
    pub amount: u64,
    pub recorder: AccountAddress,
    pub at: Timestamp,
}

/// v6: mirror of kuasa-registry v2's `ReceiptKey`.
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct ReceiptKey {
    pub key: MandateKey,
    pub order: HashSha2256,
}

/// v6: the operator lists (or delists) a merchant whose receipts count for parametric claims.
#[derive(Serialize, SchemaType, Clone, Copy, Debug)]
pub struct SetMerchant {
    pub account: AccountAddress,
    pub listed: bool,
}

/// Two receipts within this many milliseconds are one order paid twice (the AM10 rule the assessor applies).
pub const DUPLICATE_WINDOW_MS: u64 = 10 * 60_000;

/// v6: a duplicate-payment claim anyone can file: the two orders, as recorded on kuasa-registry v2.
#[derive(Serialize, SchemaType, Clone, Copy, Debug)]
pub struct FileParametric {
    pub policy_id: u64,
    pub order_a: HashSha2256,
    pub order_b: HashSha2256,
}

/// v6: the keeper bounty: paid per approved parametric claim to whoever filed it, from `pool` (CCD held here).
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct Bounty {
    pub per_claim: Amount,
    pub pool: Amount,
}

/// Mirror of the kuasa registry `MandateEntry` (field order must match exactly).
#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct MandateEntry {
    pub owner: AccountAddress,
    pub payer: AccountAddress,
    pub agent_registry: ContractAddress,
    pub agent_token: String,
    pub uri: String,
    pub max_total: u64,
    pub spent: u64,
    pub valid_until: Timestamp,
    pub revoked: bool,
    pub recorders: Vec<AccountAddress>,
    pub receipts: u64,
    pub incidents: u64,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct InitParams {
    pub operator: AccountAddress,
    pub registry: ContractAddress,
    /// v2: claims whose amount above the deductible is at most this may be approved automatically.
    pub auto_pay_limit: u64,
    /// v2: how long after the assessment parties can object before an automatic approval.
    pub objection_window_ms: u64,
    /// v3: CCD an objector must lock with an objection (returned if the claim is rejected).
    pub objection_bond: Amount,
    /// v3: where forfeited objection bonds and slashed operator bonds go (the pool account), never the operator.
    pub pool: AccountAddress,
}

/// v3: bond rules (separate view, so the v2 `rules` view keeps its layout).
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct BondRules {
    pub objection_bond: Amount,
    pub pool: AccountAddress,
}

/// v3: per-policy terms. They can only tighten the published rules (lower limit, longer window).
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct Terms {
    pub auto_pay_limit: u64,
    pub objection_window_ms: u64,
    /// sha256 of the owner-signed AP2 intent the policy was bought under, if any.
    pub intent: Option<HashSha2256>,
}

#[derive(Serialize, SchemaType, Clone, Copy, Debug)]
pub struct SetTerms {
    pub policy_id: u64,
    pub terms: Terms,
}

/// v3: a bond posted for an agent payer by its operator (the poster).
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct Bond {
    pub poster: AccountAddress,
    pub amount: Amount,
}

/// The published automation rules, enforced by `autoApprove` and `objectClaim`.
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct AutoRules {
    pub auto_pay_limit: u64,
    pub objection_window_ms: u64,
}

#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub enum PolicyKind {
    Period,
    Order(HashSha2256),
}

#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub enum PolicyStatus {
    Active,
    Cancelled,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct Policy {
    pub holder: AccountAddress,
    pub agent_payer: AccountAddress,
    pub agent_token: String,
    pub mandate: MandateKey,
    pub kind: PolicyKind,
    pub limit: u64,
    pub deductible: u64,
    pub premium: u64,
    pub premium_tx: HashSha2256,
    pub valid_from: Timestamp,
    pub valid_until: Timestamp,
    pub paid_out: u64,
    pub status: PolicyStatus,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct IssuePolicy {
    pub holder: AccountAddress,
    pub agent_payer: AccountAddress,
    pub agent_token: String,
    pub mandate: MandateKey,
    pub kind: PolicyKind,
    pub limit: u64,
    pub deductible: u64,
    pub premium: u64,
    pub premium_tx: HashSha2256,
    pub valid_until: Timestamp,
}

#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub enum ClaimKind {
    AgentMistake,
    WrongItem,
    MerchantLoss,
}

#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub enum ClaimStatus {
    Filed,
    Assessed { ok: bool, reason: HashSha2256 },
    Approved,
    Rejected,
    Paid { payout_tx: HashSha2256 },
    Fraud { disclosure: HashSha2256 },
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct Claim {
    pub policy_id: u64,
    pub claimant: AccountAddress,
    pub kind: ClaimKind,
    pub amount: u64,
    pub evidence: HashSha2256,
    pub orders: Vec<HashSha2256>,
    pub status: ClaimStatus,
    pub payout: u64,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct FileClaim {
    pub policy_id: u64,
    pub kind: ClaimKind,
    pub amount: u64,
    pub evidence: HashSha2256,
    /// Order hashes from the mandate registry receipts this claim rests on (1 or 2).
    pub orders: Vec<HashSha2256>,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct AssessParams {
    pub claim_id: u64,
    pub ok: bool,
    pub reason: HashSha2256,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct DecideParams {
    pub claim_id: u64,
    pub approve: bool,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct PayoutParams {
    pub claim_id: u64,
    pub payout_tx: HashSha2256,
    pub amount: u64,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct FraudParams {
    pub claim_id: u64,
    pub disclosure: HashSha2256,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct CoverQuery {
    pub payer: AccountAddress,
    pub order: Option<HashSha2256>,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct CoverView {
    pub period_remaining: u64,
    pub order_limit: u64,
    pub policy_id: Option<u64>,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S = StateApi> {
    operator: AccountAddress,
    registry: ContractAddress,
    next_policy: u64,
    next_claim: u64,
    policies: StateMap<u64, Policy, S>,
    claims: StateMap<u64, Claim, S>,
    by_payer: StateMap<AccountAddress, Vec<u64>, S>,
    claimed_orders: StateSet<(u64, HashSha2256), S>,
    rules: AutoRules,
    assessed_at: StateMap<u64, Timestamp, S>,
    objected: StateSet<u64, S>,
    bond_rules: BondRules,
    terms: StateMap<u64, Terms, S>,
    /// claim -> objectors and the CCD each locked
    objection_bonds: StateMap<u64, Vec<(AccountAddress, Amount)>, S>,
    /// agent payer -> operator bond
    bonds: StateMap<AccountAddress, Bond, S>,
    /// claims the operator filed for the agent (fileClaimFor): never grounds to slash the agent's bond
    filed_for: StateSet<u64, S>,
    /// per agent payer: claims still open (filed, assessed, approved and unpaid), and the last rejection
    open_claims: StateMap<AccountAddress, u32, S>,
    last_rejected: StateMap<AccountAddress, Timestamp, S>,
    /// v5: claim -> escalation state, and the claimant side's counter-objection bonds
    disputes: StateMap<u64, Dispute, S>,
    counter_bonds: StateMap<u64, Vec<(AccountAddress, Amount)>, S>,
    /// v5.1: the latest proof-of-reserves anchor (Merkle-sum root of the capital providers' balances)
    reserves: Option<ReservesAnchor>,
    /// v6: parametric claims -> who filed them (the keeper owed the bounty), and the bounty pool
    parametric: StateMap<u64, AccountAddress, S>,
    bounty: Bounty,
    /// v6: merchants (receipt recorders) whose receipts count for parametric claims
    merchants: StateSet<AccountAddress, S>,
    /// v6: every (mandate, order) a parametric claim was ever filed on, under any policy: never released, so a pair
    /// is claimed once per mandate (a vetoed pair cannot come back through another policy on the same mandate)
    parametric_orders: StateSet<(MandateKey, HashSha2256), S>,
    /// v7: oracle accounts whose attested events file claims (`fileOracle`), and the claims they filed
    oracles: StateSet<AccountAddress, S>,
    oracle_claims: StateSet<u64, S>,
    /// v7: DVM escalation
    vote_rules: VoteRules,
    votes: StateMap<u64, Vote, S>,
    vote_commits: StateMap<(u64, AccountAddress), HashSha2256, S>,
    vote_revealed: StateSet<(u64, AccountAddress), S>,
    /// v8: oracles that must attest the same event before it becomes a claim (1 = any one oracle)
    oracle_threshold: u8,
    /// v8.1: keyed by (mandate, event, sha256 of the terms), so an oracle with other terms cannot block honest ones
    oracle_pending: StateMap<(MandateKey, HashSha2256, HashSha2256), PendingOracle, S>,
    /// v8: the Ed25519 key each listed recorder signs carts and deliveries with
    merchant_keys: StateMap<AccountAddress, PublicKeyEd25519, S>,
}

/// v8: an attestation still short of the oracle threshold.
#[derive(Serialize, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct PendingOracle {
    pub policy_id: u64,
    pub amount: u64,
    pub at: Timestamp,
    pub evidence: HashSha2256,
    pub oracles: Vec<AccountAddress>,
}

/// v5.1: what the operator commits to: every provider's balance is a leaf under `root`, and the leaves sum to `sum`.
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct ReservesAnchor {
    pub root: HashSha2256,
    /// micro-EUDemo
    pub sum: u64,
    pub leaves: u32,
    pub at: Timestamp,
}

#[derive(Serialize, SchemaType)]
pub struct AnchorParams {
    pub root: HashSha2256,
    pub sum: u64,
    pub leaves: u32,
}

/// v5: per-claim escalation state (created by the first objection).
#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct Dispute {
    /// counter-objections so far; at `MAX_ROUNDS` only a human decides
    pub round: u32,
    /// objections plus counter-objections so far (at most `MAX_OBJECTIONS`)
    pub moves: u32,
    /// the bond the last move had to lock; the next move locks twice this
    pub last_bond: Amount,
    /// an objection is unanswered (true after objectClaim, false after counterObject)
    pub standing: bool,
    /// the last counter-objection: the objection window runs again from here
    pub countered_at: Option<Timestamp>,
    /// accounts that objected in the current round (one objection per account per round)
    pub round_objectors: Vec<AccountAddress>,
}

/// v5.1, operator: anchors the proof of reserves, so a provider checks its inclusion proof (GET /reserves/<account>)
/// against a root the insurer cannot change afterwards, and anyone compares `sum` with the pool's balance.
#[receive(contract = "kuasa_cover", name = "anchorReserves", parameter = "AnchorParams", error = "Error", mutable, enable_logger)]
fn anchor_reserves(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    only_operator(ctx, host)?;
    let p: AnchorParams = ctx.parameter_cursor().get()?;
    let a = ReservesAnchor { root: p.root, sum: p.sum, leaves: p.leaves, at: ctx.metadata().slot_time() };
    host.state_mut().reserves = Some(a);
    logger.log(&Event::ReservesAnchored { root: p.root, sum: p.sum, leaves: p.leaves })?;
    Ok(())
}

/// v5.1: the latest reserves anchor (None until the first one).
#[receive(contract = "kuasa_cover", name = "reserves", return_value = "Option<ReservesAnchor>", error = "Error")]
fn view_reserves(_ctx: &ReceiveContext, host: &Host<State>) -> CResult<Option<ReservesAnchor>> {
    Ok(host.state().reserves)
}

/// v5: the published escalation parameters.
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct EscalationRules {
    pub version: u32,
    pub base_bond: Amount,
    /// each move locks this many times the last bond
    pub multiplier: u32,
    pub max_rounds: u32,
    pub max_moves: u32,
    pub timeout_ms: u64,
}

#[derive(Debug, PartialEq, Eq, Reject, Serialize, SchemaType)]
pub enum Error {
    #[from(ParseError)]
    Parse,
    OnlyAccount,
    Unauthorized,
    NotFound,
    InvalidParams,
    MandateInvalid,
    PolicyInactive,
    OrderAlreadyClaimed,
    WrongStatus,
    OverLimit,
    RegistryCall,
    LogFull,
    LogMalformed,
    BondTooSmall,
    BondLocked,
    TransferFailed,
    /// v6: the two receipts are not one order paid twice under this policy
    NotADuplicate,
    /// v6: the operator's veto on a parametric claim ends with its objection window
    WindowClosed,
    /// v6: the receipts' recorder is not a listed merchant, or is the policy holder or the agent itself
    UnlistedMerchant,
    /// v6: a parametric claim is decided by the contract, not by assessClaim or autoApprove
    Parametric,
    /// v7: the sender is not a listed oracle, or is a party to the policy
    NotOracle,
    /// v7: a vote is open (or already decided) on this claim
    VoteOpen,
    /// v7: no vote on this claim, or not in the phase this call needs
    NoVote,
    /// v7: the sender may not vote on this claim (a party to it), or already committed / revealed
    NotVoter,
    /// v7: the reveal does not match the commitment, or the balance proof does not reach the snapshot root
    BadProof,
    /// v7: no reserves root anchored to weigh votes with
    NoReserves,
    /// v8: an oracle attested this event with different terms than the oracles before it
    OracleMismatch,
    /// v8: the shop's signatures do not check out, or the skus agree (no wrong item)
    NotAWrongItem,
}

impl From<LogError> for Error {
    fn from(e: LogError) -> Self {
        match e {
            LogError::Full => Error::LogFull,
            LogError::Malformed => Error::LogMalformed,
        }
    }
}

pub type CResult<T> = Result<T, Error>;

#[init(contract = "kuasa_cover", parameter = "InitParams")]
fn init(ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    let p: InitParams = ctx.parameter_cursor().get()?;
    Ok(State {
        operator: p.operator,
        registry: p.registry,
        next_policy: 0,
        next_claim: 0,
        policies: state_builder.new_map(),
        claims: state_builder.new_map(),
        by_payer: state_builder.new_map(),
        claimed_orders: state_builder.new_set(),
        rules: AutoRules { auto_pay_limit: p.auto_pay_limit, objection_window_ms: p.objection_window_ms },
        assessed_at: state_builder.new_map(),
        objected: state_builder.new_set(),
        bond_rules: BondRules { objection_bond: p.objection_bond, pool: p.pool },
        terms: state_builder.new_map(),
        objection_bonds: state_builder.new_map(),
        bonds: state_builder.new_map(),
        filed_for: state_builder.new_set(),
        open_claims: state_builder.new_map(),
        last_rejected: state_builder.new_map(),
        disputes: state_builder.new_map(),
        counter_bonds: state_builder.new_map(),
        reserves: None,
        parametric: state_builder.new_map(),
        bounty: Bounty { per_claim: Amount::zero(), pool: Amount::zero() },
        merchants: state_builder.new_set(),
        parametric_orders: state_builder.new_set(),
        oracles: state_builder.new_set(),
        oracle_claims: state_builder.new_set(),
        vote_rules: VoteRules { commit_ms: 86_400_000, reveal_ms: 86_400_000, quorum_bps: 2_000 },
        votes: state_builder.new_map(),
        vote_commits: state_builder.new_map(),
        vote_revealed: state_builder.new_set(),
        oracle_threshold: 1,
        oracle_pending: state_builder.new_map(),
        merchant_keys: state_builder.new_map(),
    })
}

#[derive(Serial, SchemaType, Debug, PartialEq, Eq)]
#[concordium(repr(u8))]
pub enum Event {
    #[concordium(tag = 0)]
    PolicyIssued { policy_id: u64, holder: AccountAddress, agent_payer: AccountAddress, limit: u64, premium: u64, valid_until: Timestamp },
    #[concordium(tag = 1)]
    ClaimFiled { claim_id: u64, policy_id: u64, claimant: AccountAddress, amount: u64 },
    #[concordium(tag = 2)]
    ClaimAssessed { claim_id: u64, ok: bool, reason: HashSha2256 },
    #[concordium(tag = 3)]
    ClaimDecided { claim_id: u64, approve: bool },
    #[concordium(tag = 4)]
    ClaimPaid { claim_id: u64, payout_tx: HashSha2256, amount: u64 },
    #[concordium(tag = 5)]
    ClaimFraud { claim_id: u64, disclosure: HashSha2256 },
    #[concordium(tag = 6)]
    PolicyCancelled { policy_id: u64 },
    #[concordium(tag = 7)]
    ClaimObjected { claim_id: u64, by: AccountAddress },
    #[concordium(tag = 8)]
    ClaimAutoApproved { claim_id: u64 },
    #[concordium(tag = 9)]
    ClaimFiledFor { claim_id: u64, by: AccountAddress },
    #[concordium(tag = 10)]
    TermsSet { policy_id: u64, terms: Terms },
    #[concordium(tag = 11)]
    ObjectionBondSettled { claim_id: u64, to: AccountAddress, amount: Amount },
    #[concordium(tag = 12)]
    BondPosted { payer: AccountAddress, poster: AccountAddress, amount: Amount },
    #[concordium(tag = 13)]
    BondSlashed { payer: AccountAddress, claim_id: u64, amount: Amount },
    #[concordium(tag = 14)]
    BondWithdrawn { payer: AccountAddress, amount: Amount },
    #[concordium(tag = 15)]
    ClaimCounterObjected { claim_id: u64, by: AccountAddress, round: u32 },
    #[concordium(tag = 16)]
    ReservesAnchored { root: HashSha2256, sum: u64, leaves: u32 },
    #[concordium(tag = 17)]
    ParametricFiled { claim_id: u64, policy_id: u64, by: AccountAddress, amount: u64 },
    #[concordium(tag = 18)]
    BountyPaid { claim_id: u64, to: AccountAddress, amount: Amount },
    #[concordium(tag = 19)]
    BountyFunded { by: Address, amount: Amount, pool: Amount },
    #[concordium(tag = 20)]
    OracleFiled { claim_id: u64, policy_id: u64, oracle: AccountAddress, event: HashSha2256, amount: u64 },
    #[concordium(tag = 21)]
    VoteStarted { claim_id: u64, root: HashSha2256, total: u64, commit_end: Timestamp, reveal_end: Timestamp },
    #[concordium(tag = 22)]
    VoteCommitted { claim_id: u64, by: AccountAddress },
    #[concordium(tag = 23)]
    VoteRevealed { claim_id: u64, by: AccountAddress, approve: bool, weight: u64 },
    #[concordium(tag = 24)]
    VoteResolved { claim_id: u64, yes: u64, no: u64, decided: bool, approve: bool },
    #[concordium(tag = 25)]
    OracleAttested { policy_id: u64, event: HashSha2256, oracle: AccountAddress, count: u8 },
    #[concordium(tag = 26)]
    WrongItemFiled { claim_id: u64, policy_id: u64, by: AccountAddress, order: HashSha2256, amount: u64 },
}

fn sender_account(ctx: &ReceiveContext) -> CResult<AccountAddress> {
    match ctx.sender() {
        Address::Account(a) => Ok(a),
        Address::Contract(_) => Err(Error::OnlyAccount),
    }
}

fn only_operator(ctx: &ReceiveContext, host: &Host<State>) -> CResult<()> {
    ensure!(sender_account(ctx)? == host.state().operator, Error::Unauthorized);
    Ok(())
}

/// Claims may be filed up to this long after a policy ends (for orders inside its period).
const CLAIMS_WINDOW_MS: u64 = 30 * 86_400_000;

fn read_mandate(host: &Host<State>, key: &MandateKey) -> CResult<MandateEntry> {
    let registry = host.state().registry;
    let mut ret = host
        .invoke_contract_read_only(&registry, key, EntrypointName::new_unchecked("view"), Amount::zero())
        .map_err(|_| Error::RegistryCall)?
        .ok_or(Error::RegistryCall)?;
    let mandate: Option<MandateEntry> = ret.get().map_err(|_| Error::RegistryCall)?;
    mandate.ok_or(Error::MandateInvalid)
}

/// A claim of this payer left the open set (rejected or paid).
fn close_claim<S: HasStateApi>(state: &mut State<S>, payer: AccountAddress) {
    if let Some(mut n) = state.open_claims.get_mut(&payer) {
        *n = n.saturating_sub(1);
    }
}

fn is_live(p: &Policy, now: Timestamp) -> bool {
    p.status == PolicyStatus::Active && p.valid_from <= now && now <= p.valid_until
}

/// Issue a policy after the premium settled. Checks the mandate in the kuasa registry.
#[receive(contract = "kuasa_cover", name = "issuePolicy", parameter = "IssuePolicy", return_value = "u64", error = "Error", mutable, enable_logger)]
fn issue_policy(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<u64> {
    only_operator(ctx, host)?;
    let p: IssuePolicy = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    ensure!(p.limit > 0 && p.valid_until > now && p.deductible < p.limit, Error::InvalidParams);

    let m = read_mandate(host, &p.mandate)?;
    ensure!(!m.revoked && m.valid_until >= now, Error::MandateInvalid);
    ensure!(m.owner == p.holder && m.payer == p.agent_payer && p.limit <= m.max_total, Error::MandateInvalid);

    let state = host.state_mut();
    let id = state.next_policy;
    state.next_policy += 1;
    let policy = Policy {
        holder: p.holder,
        agent_payer: p.agent_payer,
        agent_token: p.agent_token,
        mandate: p.mandate,
        kind: p.kind,
        limit: p.limit,
        deductible: p.deductible,
        premium: p.premium,
        premium_tx: p.premium_tx,
        valid_from: now,
        valid_until: p.valid_until,
        paid_out: 0,
        status: PolicyStatus::Active,
    };
    logger.log(&Event::PolicyIssued { policy_id: id, holder: policy.holder, agent_payer: policy.agent_payer, limit: policy.limit, premium: policy.premium, valid_until: policy.valid_until })?;
    let payer = policy.agent_payer;
    let _ = state.policies.insert(id, policy);
    state.by_payer.entry(payer).or_insert_with(Vec::new).modify(|v| v.push(id));
    Ok(id)
}

/// File a claim. Buyer claims come from the agent payer or the holder; merchant-loss claims
/// only from a merchant the mandate authorises to record receipts (so strangers cannot squat
/// orders). Each order backs at most one open claim per policy; a rejected claim releases it.
/// Claims close 30 days after the policy ends; whether each order falls inside the policy
/// period is checked by the assessor against the on-chain receipt.
#[receive(contract = "kuasa_cover", name = "fileClaim", parameter = "FileClaim", return_value = "u64", error = "Error", mutable, enable_logger)]
fn file_claim(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<u64> {
    let p: FileClaim = ctx.parameter_cursor().get()?;
    let claimant = sender_account(ctx)?;
    file(ctx, host, logger, p, claimant)
}

/// v3, parametric: the operator files a duplicate-order claim (AgentMistake) it detected on-chain,
/// on behalf of the agent. The claimant recorded is the agent payer, who is also the only possible
/// recipient; `ClaimFiledFor` shows who filed it. Assessment and decision work as for any claim.
#[receive(contract = "kuasa_cover", name = "fileClaimFor", parameter = "FileClaim", return_value = "u64", error = "Error", mutable, enable_logger)]
fn file_claim_for(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<u64> {
    only_operator(ctx, host)?;
    let p: FileClaim = ctx.parameter_cursor().get()?;
    ensure!(p.kind == ClaimKind::AgentMistake && p.orders.len() == 2, Error::InvalidParams);
    let payer = host.state().policies.get(&p.policy_id).ok_or(Error::NotFound)?.agent_payer;
    let id = file(ctx, host, logger, p, payer)?;
    let _ = host.state_mut().filed_for.insert(id);
    logger.log(&Event::ClaimFiledFor { claim_id: id, by: sender_account(ctx)? })?;
    Ok(id)
}

fn file(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger, p: FileClaim, claimant: AccountAddress) -> CResult<u64> {
    ensure!(!p.orders.is_empty() && p.orders.len() <= 2 && p.amount > 0, Error::InvalidParams);
    let now = ctx.metadata().slot_time();
    let (mandate_key, payer, holder) = {
        let policy = host.state().policies.get(&p.policy_id).ok_or(Error::NotFound)?;
        ensure!(policy.status == PolicyStatus::Active, Error::PolicyInactive);
        let closes = policy.valid_until.checked_add(Duration::from_millis(CLAIMS_WINDOW_MS)).ok_or(Error::InvalidParams)?;
        ensure!(now <= closes, Error::PolicyInactive);
        (policy.mandate, policy.agent_payer, policy.holder)
    };
    if p.kind == ClaimKind::MerchantLoss {
        ensure!(read_mandate(host, &mandate_key)?.recorders.contains(&claimant), Error::Unauthorized);
    } else {
        ensure!(claimant == payer || claimant == holder, Error::Unauthorized);
    }
    let state = host.state_mut();
    for o in p.orders.iter() {
        ensure!(!state.claimed_orders.contains(&(p.policy_id, *o)), Error::OrderAlreadyClaimed);
    }
    state.open_claims.entry(payer).or_insert(0).modify(|n| *n += 1);
    for o in p.orders.iter() {
        let _ = state.claimed_orders.insert((p.policy_id, *o));
    }
    let id = state.next_claim;
    state.next_claim += 1;
    logger.log(&Event::ClaimFiled { claim_id: id, policy_id: p.policy_id, claimant, amount: p.amount })?;
    let _ = state.claims.insert(id, Claim {
        policy_id: p.policy_id,
        claimant,
        kind: p.kind,
        amount: p.amount,
        evidence: p.evidence,
        orders: p.orders,
        status: ClaimStatus::Filed,
        payout: 0,
    });
    Ok(id)
}

/// Record the rule-based assessment (operator).
#[receive(contract = "kuasa_cover", name = "assessClaim", parameter = "AssessParams", error = "Error", mutable, enable_logger)]
fn assess_claim(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    only_operator(ctx, host)?;
    let p: AssessParams = ctx.parameter_cursor().get()?;
    ensure!(host.state().parametric.get(&p.claim_id).is_none(), Error::Parametric); // v6: its window cannot be moved
    // v4: an objected claim cannot be re-assessed, or the operator could move the objection window
    // (and the objectors' reclaim deadline) forward for ever
    ensure!(!host.state().objected.contains(&p.claim_id), Error::WrongStatus);
    let mut c = host.state_mut().claims.get_mut(&p.claim_id).ok_or(Error::NotFound)?;
    ensure!(matches!(c.status, ClaimStatus::Filed | ClaimStatus::Assessed { .. }), Error::WrongStatus);
    c.status = ClaimStatus::Assessed { ok: p.ok, reason: p.reason };
    drop(c);
    let now = ctx.metadata().slot_time();
    let _ = host.state_mut().assessed_at.insert(p.claim_id, now); // the objection window starts here
    logger.log(&Event::ClaimAssessed { claim_id: p.claim_id, ok: p.ok, reason: p.reason })?;
    Ok(())
}

/// Human decision, submitted by the operator. Approval requires a positive assessment.
#[receive(contract = "kuasa_cover", name = "decideClaim", parameter = "DecideParams", error = "Error", mutable, enable_logger)]
fn decide_claim(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    only_operator(ctx, host)?;
    let p: DecideParams = ctx.parameter_cursor().get()?;
    // v6: a parametric claim was decided by the contract's own check; the operator may veto it only inside its window
    if host.state().parametric.get(&p.claim_id).is_some() && !p.approve {
        ensure!(ctx.metadata().slot_time() < window_end(host, p.claim_id)?, Error::WindowClosed);
    }
    // v7: once the stakers vote, the operator decides only a vote that failed its quorum
    let vote = host.state().votes.get(&p.claim_id).map(|v| *v);
    if let Some(v) = vote {
        ensure!(v.resolved && !v.decided, Error::VoteOpen);
    }
    // v8.1: an operator that objected is a party; once the claimant side answered it, the operator cannot also be the
    // judge (and take the counter bonds): the dispute goes on to the stakers' vote (or a vote without quorum)
    let operator = host.state().operator;
    // v8.2: only rejecting is barred (it would hand the operator the counter bonds); approving is always open, or a
    // claim above the automatic limit that was countered could never end
    if !p.approve && vote.is_none() && has_bond(&host.state().objection_bonds, p.claim_id, operator) && host.state().counter_bonds.get(&p.claim_id).map(|v| !v.is_empty()).unwrap_or(false) {
        bail!(Error::Unauthorized);
    }
    decide(host, logger, ctx.metadata().slot_time(), p)
}

fn decide(host: &mut Host<State>, logger: &mut Logger, now: Timestamp, p: DecideParams) -> CResult<()> {
    let state = host.state_mut();
    let (policy_id, orders) = {
        let mut c = state.claims.get_mut(&p.claim_id).ok_or(Error::NotFound)?;
        c.status = match (c.status, p.approve) {
            (ClaimStatus::Assessed { ok: true, .. }, true) => ClaimStatus::Approved,
            (ClaimStatus::Filed | ClaimStatus::Assessed { .. }, false) => ClaimStatus::Rejected,
            _ => bail!(Error::WrongStatus),
        };
        (c.policy_id, c.orders.clone())
    };
    if !p.approve {
        // v6: a vetoed parametric pair stays claimed, or anyone could file it again and re-open the window until the
        // operator misses one veto; other rejected claims release their orders for a better-evidenced filing
        if state.parametric.get(&p.claim_id).is_none() {
            for o in orders {
                state.claimed_orders.remove(&(policy_id, o));
            }
        }
        let payer = state.policies.get(&policy_id).ok_or(Error::NotFound)?.agent_payer;
        close_claim(state, payer);
        let _ = state.last_rejected.insert(payer, now);
    }
    logger.log(&Event::ClaimDecided { claim_id: p.claim_id, approve: p.approve })?;
    settle_bonds(host, logger, p.claim_id, p.approve)
}

/// Settles a decided claim's dispute bonds. The winning side (counter-objectors if the claim is approved,
/// objectors if rejected) takes its own bonds back plus the losing side's, pro rata to what each locked;
/// rounding dust, and the whole losing pot when the winning side locked nothing, goes to the pool account
/// (so with no counter-objection this is v4: upheld objections get their bond back, failed ones forfeit it).
fn settle_bonds(host: &mut Host<State>, logger: &mut Logger, claim_id: u64, claimant_wins: bool) -> CResult<()> {
    let objections = host.state().objection_bonds.get(&claim_id).map(|b| b.clone()).unwrap_or_default();
    let counters = host.state().counter_bonds.get(&claim_id).map(|b| b.clone()).unwrap_or_default();
    let (winners, losers) = if claimant_wins { (counters, objections) } else { (objections, counters) };
    let sum = |v: &Vec<(AccountAddress, Amount)>| v.iter().map(|(_, a)| a.micro_ccd as u128).sum::<u128>();
    let (pot, staked) = (sum(&losers), sum(&winners));
    let mut paid = 0u128;
    for (to, amount) in winners {
        if amount == Amount::zero() {
            continue;
        }
        let share = pot * amount.micro_ccd as u128 / staked; // staked > 0: this entry is part of it
        paid += share;
        let total = Amount::from_micro_ccd(amount.micro_ccd + share as u64);
        host.invoke_transfer(&to, total).map_err(|_| Error::TransferFailed)?;
        logger.log(&Event::ObjectionBondSettled { claim_id, to, amount: total })?;
    }
    let rest = Amount::from_micro_ccd((pot - paid) as u64);
    if rest > Amount::zero() {
        let pool = host.state().bond_rules.pool;
        host.invoke_transfer(&pool, rest).map_err(|_| Error::TransferFailed)?;
        logger.log(&Event::ObjectionBondSettled { claim_id, to: pool, amount: rest })?;
    }
    let state = host.state_mut();
    state.objection_bonds.remove(&claim_id);
    state.counter_bonds.remove(&claim_id);
    Ok(())
}

/// The rules that apply to a policy: its own terms where they are stricter, the published rules otherwise.
fn effective_rules(host: &Host<State>, policy_id: u64) -> AutoRules {
    let r = host.state().rules;
    match host.state().terms.get(&policy_id) {
        Some(t) => AutoRules { auto_pay_limit: r.auto_pay_limit.min(t.auto_pay_limit), objection_window_ms: r.objection_window_ms.max(t.objection_window_ms) },
        None => r,
    }
}

fn window_end(host: &Host<State>, claim_id: u64) -> CResult<Timestamp> {
    let assessed = host.state().assessed_at.get(&claim_id).map(|t| *t).ok_or(Error::WrongStatus)?;
    // v5: a counter-objection re-opens the window from its own time
    let at = host.state().disputes.get(&claim_id).and_then(|d| d.countered_at).unwrap_or(assessed);
    let policy_id = host.state().claims.get(&claim_id).ok_or(Error::NotFound)?.policy_id;
    at.checked_add(Duration::from_millis(effective_rules(host, policy_id).objection_window_ms)).ok_or(Error::InvalidParams)
}

/// During the objection window a party to the claim (policy holder, agent payer, claimant, or a
/// recorder of the mandate, i.e. the merchant) can object; an objected claim is never approved
/// automatically, only by a human decision.
/// v3: the objector locks at least `objection_bond` CCD with the objection.
#[receive(contract = "kuasa_cover", name = "objectClaim", parameter = "u64", error = "Error", mutable, payable, enable_logger)]
fn object_claim(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount, logger: &mut Logger) -> CResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let by = sender_account(ctx)?;
    // v4: one objection per account, and each further objection on the same claim locks twice the
    // bond of the one before (an escalation game: re-opening a dispute gets dearer every round)
    // v5: once per account per round, not after the last round, never by an account on the claimant side
    let dispute = host.state().disputes.get(&id).map(|d| d.clone());
    if let Some(d) = &dispute {
        ensure!(!d.round_objectors.contains(&by) && d.round < MAX_ROUNDS, Error::Unauthorized);
    }
    ensure!(!has_bond(&host.state().counter_bonds, id, by), Error::Unauthorized);
    let price = next_bond(host, id)?;
    ensure!(amount >= price, Error::BondTooSmall);
    let (policy_id, claimant, kind) = {
        let c = host.state().claims.get(&id).ok_or(Error::NotFound)?;
        ensure!(matches!(c.status, ClaimStatus::Assessed { ok: true, .. }), Error::WrongStatus);
        (c.policy_id, c.claimant, c.kind)
    };
    ensure!(ctx.metadata().slot_time() < window_end(host, id)?, Error::WrongStatus);
    let (holder, payer, mandate) = {
        let p = host.state().policies.get(&policy_id).ok_or(Error::NotFound)?;
        (p.holder, p.agent_payer, p.mandate)
    };
    // v5.1: the claimant side (who may counter) cannot also object: its own objections would only burn the
    // move cap and leave the other side without an answer
    let claimant_side = by == claimant || (kind != ClaimKind::MerchantLoss && (by == payer || by == holder));
    // v8: the operator is a party too: its objection is how it holds a parametric claim for a human (on v6 and v7 it
    // could not, so a claim it meant to hold was vetoed instead)
    let party = by == holder || by == payer || by == host.state().operator || read_mandate(host, &mandate)?.recorders.contains(&by);
    ensure!(party && !claimant_side, Error::Unauthorized);
    let _ = host.state_mut().objected.insert(id);
    // recorded even at zero bond, so the one-per-account rule holds whatever the published bond is
    host.state_mut().objection_bonds.entry(id).or_insert_with(Vec::new).modify(|v| v.push((by, amount)));
    let mut d = dispute.unwrap_or(Dispute { round: 0, moves: 0, last_bond: Amount::zero(), standing: false, countered_at: None, round_objectors: Vec::new() });
    d.moves += 1;
    d.last_bond = price;
    d.standing = true;
    d.round_objectors.push(by);
    let _ = host.state_mut().disputes.insert(id, d);
    logger.log(&Event::ClaimObjected { claim_id: id, by })?;
    Ok(())
}

fn has_bond<S: HasStateApi>(map: &StateMap<u64, Vec<(AccountAddress, Amount)>, S>, id: u64, by: AccountAddress) -> bool {
    map.get(&id).map(|v| v.iter().any(|(a, _)| *a == by)).unwrap_or(false)
}

/// v5: the claimant side answers a standing objection by locking twice the last bond (`objectionBondFor`
/// gives the price). Open to whoever may file the claim: the claimant, and for buyer claims also the agent
/// payer and the policy holder; never to an account that objected to it. The objection window runs again
/// from now: if no one re-objects inside it, the claim can be approved automatically again (within the
/// rules). The `MAX_ROUNDS`-th counter ends the game: after it only a human decides.
#[receive(contract = "kuasa_cover", name = "counterObject", parameter = "u64", error = "Error", mutable, payable, enable_logger)]
fn counter_object(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount, logger: &mut Logger) -> CResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let by = sender_account(ctx)?;
    let (policy_id, claimant, kind) = {
        let c = host.state().claims.get(&id).ok_or(Error::NotFound)?;
        ensure!(matches!(c.status, ClaimStatus::Assessed { ok: true, .. }), Error::WrongStatus);
        (c.policy_id, c.claimant, c.kind)
    };
    let (holder, payer) = host.state().policies.get(&policy_id).map(|p| (p.holder, p.agent_payer)).ok_or(Error::NotFound)?;
    let may_file = by == claimant || (kind != ClaimKind::MerchantLoss && (by == payer || by == holder));
    ensure!(may_file && !has_bond(&host.state().objection_bonds, id, by), Error::Unauthorized);
    let mut d = host.state().disputes.get(&id).map(|d| d.clone()).ok_or(Error::WrongStatus)?;
    ensure!(d.standing && d.round < MAX_ROUNDS, Error::WrongStatus);
    let price = next_bond(host, id)?;
    ensure!(amount >= price, Error::BondTooSmall);
    d.round += 1;
    d.moves += 1;
    d.last_bond = price;
    d.standing = false;
    d.countered_at = Some(ctx.metadata().slot_time());
    d.round_objectors.clear();
    let round = d.round;
    let _ = host.state_mut().disputes.insert(id, d);
    host.state_mut().counter_bonds.entry(id).or_insert_with(Vec::new).modify(|v| v.push((by, amount)));
    logger.log(&Event::ClaimCounterObjected { claim_id: id, by, round })?;
    Ok(())
}

/// v5: the bond the next move (objection or counter-objection) on a claim must lock: the published bond
/// first, then twice the last one (base * 2^moves), for at most `MAX_OBJECTIONS` moves.
fn next_bond(host: &Host<State>, id: u64) -> CResult<Amount> {
    let moves = host.state().disputes.get(&id).map(|d| d.moves as usize).unwrap_or(0);
    ensure!(moves < MAX_OBJECTIONS, Error::InvalidParams);
    Ok(escalated_bond(host.state().bond_rules.objection_bond, moves))
}

/// v5: a claim's escalation state (None until its first objection).
#[receive(contract = "kuasa_cover", name = "dispute", parameter = "u64", return_value = "Option<Dispute>", error = "Error")]
fn view_dispute(ctx: &ReceiveContext, host: &Host<State>) -> CResult<Option<Dispute>> {
    let id: u64 = ctx.parameter_cursor().get()?;
    Ok(host.state().disputes.get(&id).map(|d| d.clone()))
}

/// v5: the published escalation parameters.
#[receive(contract = "kuasa_cover", name = "escalationRules", return_value = "EscalationRules", error = "Error")]
fn view_escalation_rules(_ctx: &ReceiveContext, host: &Host<State>) -> CResult<EscalationRules> {
    Ok(EscalationRules { version: 5, base_bond: host.state().bond_rules.objection_bond, multiplier: 2, max_rounds: MAX_ROUNDS, max_moves: MAX_OBJECTIONS as u32, timeout_ms: OBJECTION_TIMEOUT_MS })
}

/// v4: at most this many objections per claim (v5: objections plus counter-objections).
pub const MAX_OBJECTIONS: usize = 8;
/// v5: after this many counter-objections only a human decides.
pub const MAX_ROUNDS: u32 = 3;
/// v4: an objector whose claim is still undecided this long after its objection window ended takes the bond back.
pub const OBJECTION_TIMEOUT_MS: u64 = 14 * 86_400_000;

/// v4: the bond the n-th objection (0-based) on a claim must lock: the published bond, doubled per earlier objection.
pub fn escalated_bond(base: Amount, earlier: usize) -> Amount {
    Amount::from_micro_ccd(base.micro_ccd.saturating_mul(1u64 << earlier.min(32)))
}

/// v4: the bond the next objection on this claim must lock (public, so an objector knows the price).
#[receive(contract = "kuasa_cover", name = "objectionBondFor", parameter = "u64", return_value = "Amount", error = "Error")]
fn objection_bond_for(ctx: &ReceiveContext, host: &Host<State>) -> CResult<Amount> {
    let id: u64 = ctx.parameter_cursor().get()?;
    next_bond(host, id)
}

/// v4: an operator that never decides an objected claim cannot keep the objectors' CCD: once the claim
/// is still undecided `OBJECTION_TIMEOUT_MS` after its objection window, each objector takes its own bond back.
#[receive(contract = "kuasa_cover", name = "reclaimObjectionBond", parameter = "u64", error = "Error", mutable, enable_logger)]
fn reclaim_objection_bond(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let by = sender_account(ctx)?;
    let undecided = matches!(host.state().claims.get(&id).ok_or(Error::NotFound)?.status, ClaimStatus::Filed | ClaimStatus::Assessed { .. });
    ensure!(undecided, Error::WrongStatus);
    let due = window_end(host, id)?.checked_add(Duration::from_millis(OBJECTION_TIMEOUT_MS)).ok_or(Error::InvalidParams)?;
    ensure!(ctx.metadata().slot_time() >= due, Error::BondLocked);
    // v5: every bond this account locked on the claim, objections and counter-objections alike. The moves stay
    // on record (an objection still blocks auto-approval); only the CCD leaves.
    let mut amount = Amount::zero();
    let state = host.state_mut();
    for map in [&mut state.objection_bonds, &mut state.counter_bonds] {
        if let Some(mut bonds) = map.get_mut(&id) {
            for b in bonds.iter_mut().filter(|(a, _)| *a == by) {
                amount += b.1;
                b.1 = Amount::zero();
            }
        }
    }
    ensure!(amount > Amount::zero(), Error::NotFound);
    host.invoke_transfer(&by, amount).map_err(|_| Error::TransferFailed)?;
    logger.log(&Event::ObjectionBondSettled { claim_id: id, to: by, amount })?;
    Ok(())
}

/// Automatic approval (operator), only within the published rules: a positively assessed claim,
/// not a wrong item, at most `auto_pay_limit` above the deductible, after the objection window,
/// and with no objection. Everything else needs `decideClaim` (a human).
#[receive(contract = "kuasa_cover", name = "autoApprove", parameter = "u64", error = "Error", mutable, enable_logger)]
fn auto_approve(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    only_operator(ctx, host)?;
    let id: u64 = ctx.parameter_cursor().get()?;
    ensure!(host.state().parametric.get(&id).is_none(), Error::Parametric); // v6: finalizeParametric, which pays the keeper
    ensure!(ctx.metadata().slot_time() >= window_end(host, id)?, Error::WrongStatus);
    // v5: an objection blocks it unless the claimant side answered it and the re-opened window passed with no
    // re-objection; after `MAX_ROUNDS` counters only a human decides
    if let Some(d) = host.state().disputes.get(&id) {
        // v5.1: nor once the move cap is spent (the objecting side could not answer the last counter)
        ensure!(!d.standing && d.round < MAX_ROUNDS && (d.moves as usize) < MAX_OBJECTIONS, Error::Unauthorized);
    }
    let (kind, amount, policy_id) = {
        let c = host.state().claims.get(&id).ok_or(Error::NotFound)?;
        ensure!(matches!(c.status, ClaimStatus::Assessed { ok: true, .. }), Error::WrongStatus);
        (c.kind, c.amount, c.policy_id)
    };
    ensure!(kind != ClaimKind::WrongItem, Error::Unauthorized);
    let deductible = host.state().policies.get(&policy_id).ok_or(Error::NotFound)?.deductible;
    ensure!(amount.saturating_sub(deductible) <= effective_rules(host, policy_id).auto_pay_limit, Error::OverLimit);
    host.state_mut().claims.get_mut(&id).ok_or(Error::NotFound)?.status = ClaimStatus::Approved;
    logger.log(&Event::ClaimAutoApproved { claim_id: id })?;
    settle_bonds(host, logger, id, true)
}

#[receive(contract = "kuasa_cover", name = "rules", return_value = "AutoRules", error = "Error")]
fn view_rules(_ctx: &ReceiveContext, host: &Host<State>) -> CResult<AutoRules> {
    Ok(host.state().rules)
}

/// Record the treasury payout of an approved claim; never beyond the policy limit.
#[receive(contract = "kuasa_cover", name = "recordPayout", parameter = "PayoutParams", error = "Error", mutable, enable_logger)]
fn record_payout(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    only_operator(ctx, host)?;
    let p: PayoutParams = ctx.parameter_cursor().get()?;
    let state = host.state_mut();
    let (policy_id, claimed) = {
        let c = state.claims.get(&p.claim_id).ok_or(Error::NotFound)?;
        ensure!(c.status == ClaimStatus::Approved, Error::WrongStatus);
        (c.policy_id, c.amount)
    };
    {
        let mut policy = state.policies.get_mut(&policy_id).ok_or(Error::NotFound)?;
        let paid = policy.paid_out.checked_add(p.amount).ok_or(Error::OverLimit)?;
        // never more than was claimed; zero only closes a claim whose policy limit is already used up
        // (otherwise an approved claim could never leave Approved, and kuasa-market would slash for it)
        let exhausted = policy.paid_out >= policy.limit;
        ensure!(paid <= policy.limit && p.amount <= claimed && (p.amount > 0 || exhausted), Error::OverLimit);
        policy.paid_out = paid;
    }
    let payer = state.policies.get(&policy_id).ok_or(Error::NotFound)?.agent_payer;
    close_claim(state, payer);
    let mut c = state.claims.get_mut(&p.claim_id).ok_or(Error::NotFound)?;
    c.status = ClaimStatus::Paid { payout_tx: p.payout_tx };
    c.payout = p.amount;
    logger.log(&Event::ClaimPaid { claim_id: p.claim_id, payout_tx: p.payout_tx, amount: p.amount })?;
    Ok(())
}

/// Mark a rejected claim as fraudulent, anchoring the lawful-disclosure request hash.
#[receive(contract = "kuasa_cover", name = "markFraud", parameter = "FraudParams", error = "Error", mutable, enable_logger)]
fn mark_fraud(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    only_operator(ctx, host)?;
    let p: FraudParams = ctx.parameter_cursor().get()?;
    let mut c = host.state_mut().claims.get_mut(&p.claim_id).ok_or(Error::NotFound)?;
    ensure!(c.status == ClaimStatus::Rejected, Error::WrongStatus);
    c.status = ClaimStatus::Fraud { disclosure: p.disclosure };
    let policy_id = c.policy_id;
    drop(c);
    logger.log(&Event::ClaimFraud { claim_id: p.claim_id, disclosure: p.disclosure })?;
    // Proven fraud by the agent's side costs its operator the bond, paid into the pool account.
    // A claim the operator filed itself (fileClaimFor) is never grounds to slash.
    if host.state().filed_for.contains(&p.claim_id) {
        return Ok(());
    }
    let (payer, holder) = host.state().policies.get(&policy_id).map(|p| (p.agent_payer, p.holder)).ok_or(Error::NotFound)?;
    // only fraud by the agent's side: a merchant's bogus MerchantLoss claim never costs the agent its bond
    let (claimant, kind) = host.state().claims.get(&p.claim_id).map(|c| (c.claimant, c.kind)).ok_or(Error::NotFound)?;
    if kind == ClaimKind::MerchantLoss || (claimant != payer && claimant != holder) {
        return Ok(());
    }
    let bond = host.state().bonds.get(&payer).map(|b| *b);
    if let Some(b) = bond {
        host.state_mut().bonds.remove(&payer);
        let pool = host.state().bond_rules.pool;
        host.invoke_transfer(&pool, b.amount).map_err(|_| Error::TransferFailed)?;
        logger.log(&Event::BondSlashed { payer, claim_id: p.claim_id, amount: b.amount })?;
    }
    Ok(())
}

/// v3: the operator sets a policy's terms once, right after issuing it. They can only tighten the
/// published rules (`effective_rules` takes the stricter value of each).
#[receive(contract = "kuasa_cover", name = "setTerms", parameter = "SetTerms", error = "Error", mutable, enable_logger)]
fn set_terms(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    only_operator(ctx, host)?;
    let p: SetTerms = ctx.parameter_cursor().get()?;
    ensure!(host.state().policies.get(&p.policy_id).is_some(), Error::NotFound);
    ensure!(host.state().terms.get(&p.policy_id).is_none(), Error::WrongStatus);
    let _ = host.state_mut().terms.insert(p.policy_id, p.terms);
    logger.log(&Event::TermsSet { policy_id: p.policy_id, terms: p.terms })?;
    Ok(())
}

#[receive(contract = "kuasa_cover", name = "terms", parameter = "u64", return_value = "Option<Terms>", error = "Error")]
fn view_terms(ctx: &ReceiveContext, host: &Host<State>) -> CResult<Option<Terms>> {
    let id: u64 = ctx.parameter_cursor().get()?;
    Ok(host.state().terms.get(&id).map(|t| *t))
}

#[receive(contract = "kuasa_cover", name = "bondRules", return_value = "BondRules", error = "Error")]
fn view_bond_rules(_ctx: &ReceiveContext, host: &Host<State>) -> CResult<BondRules> {
    Ok(host.state().bond_rules)
}

/// v3: an agent operator bonds its agent payer with CCD. Only the first poster may add to it.
#[receive(contract = "kuasa_cover", name = "postBond", parameter = "AccountAddress", error = "Error", mutable, payable, enable_logger)]
fn post_bond(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount, logger: &mut Logger) -> CResult<()> {
    let payer: AccountAddress = ctx.parameter_cursor().get()?;
    let poster = sender_account(ctx)?;
    ensure!(amount > Amount::zero(), Error::InvalidParams);
    // only the agent payer itself or the holder (owner) of one of its policies may bond it
    let holder = host.state().by_payer.get(&payer).map(|ids| ids.iter().any(|id| host.state().policies.get(id).map(|p| p.holder == poster).unwrap_or(false))).unwrap_or(false);
    ensure!(poster == payer || holder, Error::Unauthorized);
    let total = match host.state().bonds.get(&payer).map(|b| *b) {
        Some(b) => {
            ensure!(b.poster == poster, Error::Unauthorized);
            b.amount + amount
        }
        None => amount,
    };
    let _ = host.state_mut().bonds.insert(payer, Bond { poster, amount: total });
    logger.log(&Event::BondPosted { payer, poster, amount })?;
    Ok(())
}

#[receive(contract = "kuasa_cover", name = "bondOf", parameter = "AccountAddress", return_value = "Option<Bond>", error = "Error")]
fn view_bond(ctx: &ReceiveContext, host: &Host<State>) -> CResult<Option<Bond>> {
    let payer: AccountAddress = ctx.parameter_cursor().get()?;
    Ok(host.state().bonds.get(&payer).map(|b| *b))
}

/// v3: the poster takes the bond back, but not while a claim on this payer's policies is open
/// (filed, assessed or approved and unpaid) or was rejected less than 30 days ago (it may still
/// be marked as fraud).
#[receive(contract = "kuasa_cover", name = "withdrawBond", parameter = "AccountAddress", error = "Error", mutable, enable_logger)]
fn withdraw_bond(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    let payer: AccountAddress = ctx.parameter_cursor().get()?;
    let b = host.state().bonds.get(&payer).map(|b| *b).ok_or(Error::NotFound)?;
    ensure!(b.poster == sender_account(ctx)?, Error::Unauthorized);
    let now = ctx.metadata().slot_time();
    // locked until every policy of this payer is past its claims window (claims can still be filed
    // then, whatever the status), while a claim is open, and for 30 days after a rejection
    let claimable = |p: &Policy| p.valid_until.checked_add(Duration::from_millis(CLAIMS_WINDOW_MS)).map(|end| now <= end).unwrap_or(true);
    let live = host.state().by_payer.get(&payer).map(|ids| ids.iter().any(|id| host.state().policies.get(id).map(|p| claimable(&p)).unwrap_or(false))).unwrap_or(false);
    let open = host.state().open_claims.get(&payer).map(|n| *n).unwrap_or(0) > 0;
    let recent = host.state().last_rejected.get(&payer).map(|t| t.checked_add(Duration::from_millis(CLAIMS_WINDOW_MS)).map(|e| now < e).unwrap_or(true)).unwrap_or(false);
    ensure!(!live && !open && !recent, Error::BondLocked);
    host.state_mut().bonds.remove(&payer);
    host.invoke_transfer(&b.poster, b.amount).map_err(|_| Error::TransferFailed)?;
    logger.log(&Event::BondWithdrawn { payer, amount: b.amount })?;
    Ok(())
}

/// The holder cancels a policy; no new claims after that.
#[receive(contract = "kuasa_cover", name = "cancelPolicy", parameter = "u64", error = "Error", mutable, enable_logger)]
fn cancel_policy(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let sender = sender_account(ctx)?;
    let mut p = host.state_mut().policies.get_mut(&id).ok_or(Error::NotFound)?;
    ensure!(p.holder == sender, Error::Unauthorized);
    p.status = PolicyStatus::Cancelled;
    logger.log(&Event::PolicyCancelled { policy_id: id })?;
    Ok(())
}

#[receive(contract = "kuasa_cover", name = "policy", parameter = "u64", return_value = "Option<Policy>", error = "Error")]
fn view_policy(ctx: &ReceiveContext, host: &Host<State>) -> CResult<Option<Policy>> {
    let id: u64 = ctx.parameter_cursor().get()?;
    Ok(host.state().policies.get(&id).map(|p| p.clone()))
}

#[receive(contract = "kuasa_cover", name = "claim", parameter = "u64", return_value = "Option<Claim>", error = "Error")]
fn view_claim(ctx: &ReceiveContext, host: &Host<State>) -> CResult<Option<Claim>> {
    let id: u64 = ctx.parameter_cursor().get()?;
    Ok(host.state().claims.get(&id).map(|c| c.clone()))
}

/// Live cover for an agent payer right now: remaining period cover, and the order-specific
/// cover for `order` if given.
#[receive(contract = "kuasa_cover", name = "coverOf", parameter = "CoverQuery", return_value = "CoverView", error = "Error")]
fn cover_of(ctx: &ReceiveContext, host: &Host<State>) -> CResult<CoverView> {
    let q: CoverQuery = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let mut view = CoverView { period_remaining: 0, order_limit: 0, policy_id: None };
    let ids = host.state().by_payer.get(&q.payer).map(|v| v.clone()).unwrap_or_default();
    for id in ids {
        let Some(p) = host.state().policies.get(&id) else { continue };
        if !is_live(&p, now) {
            continue;
        }
        let left = p.limit.saturating_sub(p.paid_out);
        match p.kind {
            PolicyKind::Period if left > view.period_remaining => {
                view.period_remaining = left;
                view.policy_id = Some(id);
            }
            PolicyKind::Order(h) if Some(h) == q.order && left > view.order_limit => {
                view.order_limit = left;
                if view.policy_id.is_none() {
                    view.policy_id = Some(id);
                }
            }
            _ => {}
        }
    }
    Ok(view)
}

/// True iff the claim is approved by a human and not yet paid. A Protocol-Level Lock
/// (Enhanced) holding the pool can call this to authorise a release.
#[receive(contract = "kuasa_cover", name = "claimsAuthorized", parameter = "u64", return_value = "bool", error = "Error")]
fn claims_authorized(ctx: &ReceiveContext, host: &Host<State>) -> CResult<bool> {
    let id: u64 = ctx.parameter_cursor().get()?;
    Ok(host.state().claims.get(&id).map(|c| c.status == ClaimStatus::Approved).unwrap_or(false))
}

fn read_receipt(host: &Host<State>, key: MandateKey, order: HashSha2256) -> CResult<ReceiptRecord> {
    let registry = host.state().registry;
    let mut ret = host
        .invoke_contract_read_only(&registry, &ReceiptKey { key, order }, EntrypointName::new_unchecked("receipt"), Amount::zero())
        .map_err(|_| Error::RegistryCall)?
        .ok_or(Error::RegistryCall)?;
    let r: Option<ReceiptRecord> = ret.get().map_err(|_| Error::RegistryCall)?;
    r.ok_or(Error::NotFound)
}

/// v6: anyone files a duplicate-payment claim; the contract checks the two receipts itself and assesses it.
#[receive(contract = "kuasa_cover", name = "fileParametric", parameter = "FileParametric", return_value = "u64", error = "Error", mutable, enable_logger)]
fn file_parametric(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<u64> {
    let by = sender_account(ctx)?;
    let p: FileParametric = ctx.parameter_cursor().get()?;
    ensure!(p.order_a != p.order_b, Error::NotADuplicate);
    let policy = host.state().policies.get(&p.policy_id).ok_or(Error::NotFound)?.clone();
    ensure!(policy.kind == PolicyKind::Period, Error::InvalidParams);
    let (a, b) = (read_receipt(host, policy.mandate, p.order_a)?, read_receipt(host, policy.mandate, p.order_b)?);
    // a listed merchant, and not the policy holder or the agent writing its own receipts
    ensure!(host.state().merchants.contains(&a.recorder) && a.recorder != policy.holder && a.recorder != policy.agent_payer, Error::UnlistedMerchant);
    let inside = |r: &ReceiptRecord| policy.valid_from <= r.at && r.at <= policy.valid_until;
    let apart = if a.at > b.at { a.at.duration_since(b.at) } else { b.at.duration_since(a.at) }.map(|d| d.millis()).unwrap_or(u64::MAX);
    ensure!(
        a.key == policy.mandate && b.key == policy.mandate && a.recorder == b.recorder && a.amount == b.amount && a.amount > 0
            && a.payment_tx != b.payment_tx && apart <= DUPLICATE_WINDOW_MS && inside(&a) && inside(&b),
        Error::NotADuplicate
    );
    for o in [p.order_a, p.order_b] {
        ensure!(!host.state().parametric_orders.contains(&(policy.mandate, o)), Error::OrderAlreadyClaimed);
    }
    // filed for the agent, as the operator's fileClaimFor does: the agent payer is the claimant and the only recipient
    let claim = FileClaim { policy_id: p.policy_id, kind: ClaimKind::AgentMistake, amount: a.amount, evidence: p.order_a, orders: vec![p.order_a, p.order_b] };
    let id = file(ctx, host, logger, claim, policy.agent_payer)?;
    let reason = HashSha2256(*b"kuasa-cover-v6:parametric-AM10:1");
    let now = ctx.metadata().slot_time();
    let state = host.state_mut();
    let _ = state.filed_for.insert(id);
    let _ = state.parametric.insert(id, by);
    let _ = state.parametric_orders.insert((policy.mandate, p.order_a));
    let _ = state.parametric_orders.insert((policy.mandate, p.order_b));
    state.claims.get_mut(&id).ok_or(Error::NotFound)?.status = ClaimStatus::Assessed { ok: true, reason };
    let _ = state.assessed_at.insert(id, now); // the objection window starts here
    logger.log(&Event::ClaimAssessed { claim_id: id, ok: true, reason })?;
    logger.log(&Event::ParametricFiled { claim_id: id, policy_id: p.policy_id, by, amount: a.amount })?;
    Ok(id)
}

/// v6: after its objection window, with no standing objection, anyone approves a parametric claim; the keeper
/// who filed it is paid the bounty.
#[receive(contract = "kuasa_cover", name = "finalizeParametric", parameter = "u64", error = "Error", mutable, enable_logger)]
fn finalize_parametric(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let keeper = *host.state().parametric.get(&id).ok_or(Error::NotFound)?;
    ensure!(ctx.metadata().slot_time() >= window_end(host, id)?, Error::WrongStatus);
    // above the published auto-pay limit a human still approves it (decideClaim), as for any claim
    let (amount, policy_id) = { let c = host.state().claims.get(&id).ok_or(Error::NotFound)?; (c.amount, c.policy_id) };
    let deductible = host.state().policies.get(&policy_id).ok_or(Error::NotFound)?.deductible;
    ensure!(amount.saturating_sub(deductible) <= effective_rules(host, policy_id).auto_pay_limit, Error::OverLimit);
    ensure!(host.state().objected.contains(&id) == false || host.state().disputes.get(&id).map(|d| !d.standing && d.round < MAX_ROUNDS && (d.moves as usize) < MAX_OBJECTIONS).unwrap_or(false), Error::Unauthorized);
    {
        let mut c = host.state_mut().claims.get_mut(&id).ok_or(Error::NotFound)?;
        ensure!(matches!(c.status, ClaimStatus::Assessed { ok: true, .. }), Error::WrongStatus);
        c.status = ClaimStatus::Approved;
    }
    logger.log(&Event::ClaimAutoApproved { claim_id: id })?;
    settle_bonds(host, logger, id, true)?;
    let b = host.state().bounty;
    if b.per_claim > Amount::zero() && b.pool >= b.per_claim && !host.state().oracle_claims.contains(&id) {
        host.state_mut().bounty.pool = Amount::from_micro_ccd(b.pool.micro_ccd - b.per_claim.micro_ccd);
        host.invoke_transfer(&keeper, b.per_claim).map_err(|_| Error::TransferFailed)?;
        logger.log(&Event::BountyPaid { claim_id: id, to: keeper, amount: b.per_claim })?;
    }
    Ok(())
}

/// v6: anyone adds CCD to the keeper bounty pool.
#[receive(contract = "kuasa_cover", name = "fundBounty", error = "Error", mutable, payable, enable_logger)]
fn fund_bounty(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount, logger: &mut Logger) -> CResult<()> {
    ensure!(amount > Amount::zero(), Error::InvalidParams);
    let pool = Amount::from_micro_ccd(host.state().bounty.pool.micro_ccd.checked_add(amount.micro_ccd).ok_or(Error::InvalidParams)?);
    host.state_mut().bounty.pool = pool;
    logger.log(&Event::BountyFunded { by: ctx.sender(), amount, pool })?;
    Ok(())
}

/// v6: the operator sets the bounty per approved parametric claim.
#[receive(contract = "kuasa_cover", name = "setBounty", parameter = "Amount", error = "Error", mutable)]
fn set_bounty(ctx: &ReceiveContext, host: &mut Host<State>) -> CResult<()> {
    only_operator(ctx, host)?;
    let per_claim: Amount = ctx.parameter_cursor().get()?;
    host.state_mut().bounty.per_claim = per_claim;
    Ok(())
}

#[receive(contract = "kuasa_cover", name = "bounty", return_value = "Bounty", error = "Error")]
fn view_bounty(_ctx: &ReceiveContext, host: &Host<State>) -> CResult<Bounty> {
    Ok(host.state().bounty)
}

/// v6: the operator lists or delists a merchant whose receipts count for parametric claims.
#[receive(contract = "kuasa_cover", name = "setMerchant", parameter = "SetMerchant", error = "Error", mutable)]
fn set_merchant(ctx: &ReceiveContext, host: &mut Host<State>) -> CResult<()> {
    only_operator(ctx, host)?;
    let p: SetMerchant = ctx.parameter_cursor().get()?;
    if p.listed { let _ = host.state_mut().merchants.insert(p.account); } else { host.state_mut().merchants.remove(&p.account); }
    Ok(())
}


// ---------------------------------------------------------------------------------------------------------------
// v7: oracle-triggered parametric claims
// ---------------------------------------------------------------------------------------------------------------

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct SetOracle {
    pub account: AccountAddress,
    pub listed: bool,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct FileOracle {
    pub policy_id: u64,
    /// micro-EUDemo the attested event cost the agent
    pub amount: u64,
    /// the oracle's id for the event (e.g. the payment's transaction hash): one claim per mandate and event
    pub event: HashSha2256,
    /// when the event happened: inside the policy period, not in the future
    pub at: Timestamp,
    /// sha256 of the oracle's published attestation document
    pub evidence: HashSha2256,
}

pub const ORACLE_REASON: [u8; 32] = *b"kuasa-cover-v7:oracle-attested:1";

/// v7: the operator lists or delists an oracle. The operator itself cannot be one: an oracle's claims bypass `assessClaim`.
#[receive(contract = "kuasa_cover", name = "setOracle", parameter = "SetOracle", error = "Error", mutable)]
fn set_oracle(ctx: &ReceiveContext, host: &mut Host<State>) -> CResult<()> {
    only_operator(ctx, host)?;
    let p: SetOracle = ctx.parameter_cursor().get()?;
    ensure!(p.account != host.state().operator, Error::InvalidParams);
    if p.listed { let _ = host.state_mut().oracles.insert(p.account); } else { host.state_mut().oracles.remove(&p.account); }
    Ok(())
}

#[receive(contract = "kuasa_cover", name = "isOracle", parameter = "AccountAddress", return_value = "bool", error = "Error")]
fn is_oracle(ctx: &ReceiveContext, host: &Host<State>) -> CResult<bool> {
    let a: AccountAddress = ctx.parameter_cursor().get()?;
    Ok(host.state().oracles.contains(&a))
}

/// v7: a listed oracle files a claim for an event it attests; the contract assesses it with the oracle reason and the
/// objection window starts. From here it is a parametric claim (veto inside the window only, `finalizeParametric` after).
#[receive(contract = "kuasa_cover", name = "fileOracle", parameter = "FileOracle", return_value = "u64", error = "Error", mutable, enable_logger, crypto_primitives)]
fn file_oracle(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger, crypto: &impl HasCryptoPrimitives) -> CResult<u64> {
    let oracle = sender_account(ctx)?;
    let p: FileOracle = ctx.parameter_cursor().get()?;
    ensure!(host.state().oracles.contains(&oracle) && oracle != host.state().operator, Error::NotOracle);
    let policy = host.state().policies.get(&p.policy_id).ok_or(Error::NotFound)?.clone();
    ensure!(oracle != policy.holder && oracle != policy.agent_payer, Error::NotOracle);
    ensure!(policy.kind == PolicyKind::Period, Error::InvalidParams);
    let now = ctx.metadata().slot_time();
    ensure!(policy.valid_from <= p.at && p.at <= policy.valid_until && p.at <= now, Error::InvalidParams);
    ensure!(!host.state().parametric_orders.contains(&(policy.mandate, p.event)), Error::OrderAlreadyClaimed);
    // v8: k of n: the attestation waits until `oracle_threshold` different oracles agree on every term of it
    let k = host.state().oracle_threshold;
    if k > 1 {
        let mut terms = to_bytes(&p.policy_id);
        terms.extend(to_bytes(&p.amount));
        terms.extend(to_bytes(&p.at));
        terms.extend_from_slice(&p.evidence.0);
        let key = (policy.mandate, p.event, crypto.hash_sha2_256(&terms));
        let mut pending = host.state().oracle_pending.get(&key).map(|x| x.clone())
            .unwrap_or(PendingOracle { policy_id: p.policy_id, amount: p.amount, at: p.at, evidence: p.evidence, oracles: Vec::new() });
        ensure!(!pending.oracles.contains(&oracle), Error::Unauthorized);
        pending.oracles.push(oracle);
        // only oracles still listed count (one delisted since it attested does not)
        let listed = pending.oracles.iter().filter(|o| host.state().oracles.contains(o)).count() as u8;
        logger.log(&Event::OracleAttested { policy_id: p.policy_id, event: p.event, oracle, count: listed })?;
        if listed < k {
            let _ = host.state_mut().oracle_pending.insert(key, pending);
            return Ok(u64::MAX);
        }
        host.state_mut().oracle_pending.remove(&key);
    }
    let claim = FileClaim { policy_id: p.policy_id, kind: ClaimKind::AgentMistake, amount: p.amount, evidence: p.evidence, orders: vec![p.event] };
    let id = file(ctx, host, logger, claim, policy.agent_payer)?;
    let reason = HashSha2256(ORACLE_REASON);
    let state = host.state_mut();
    let _ = state.filed_for.insert(id);
    let _ = state.parametric.insert(id, oracle);
    let _ = state.oracle_claims.insert(id);
    let _ = state.parametric_orders.insert((policy.mandate, p.event));
    state.claims.get_mut(&id).ok_or(Error::NotFound)?.status = ClaimStatus::Assessed { ok: true, reason };
    let _ = state.assessed_at.insert(id, now);
    logger.log(&Event::ClaimAssessed { claim_id: id, ok: true, reason })?;
    logger.log(&Event::OracleFiled { claim_id: id, policy_id: p.policy_id, oracle, event: p.event, amount: p.amount })?;
    Ok(id)
}


#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct SetMerchantKey {
    pub merchant: AccountAddress,
    pub key: PublicKeyEd25519,
}

/// v8 settings, one entrypoint (a module has a limited number of exports).
#[derive(Serialize, SchemaType, Clone, Debug)]
pub enum Configure {
    /// how many different oracles must attest one event (1..=8)
    OracleThreshold(u8),
    /// the key a listed recorder signs its carts and deliveries with
    MerchantKey(SetMerchantKey),
}

/// v8, operator: `Configure`.
#[receive(contract = "kuasa_cover", name = "configure", parameter = "Configure", error = "Error", mutable)]
fn configure(ctx: &ReceiveContext, host: &mut Host<State>) -> CResult<()> {
    only_operator(ctx, host)?;
    match ctx.parameter_cursor().get()? {
        Configure::OracleThreshold(k) => {
            ensure!((1..=8).contains(&k), Error::InvalidParams);
            host.state_mut().oracle_threshold = k;
        }
        Configure::MerchantKey(p) => {
            ensure!(host.state().merchants.contains(&p.merchant), Error::UnlistedMerchant);
            let _ = host.state_mut().merchant_keys.insert(p.merchant, p.key);
        }
    }
    Ok(())
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct SkuNote {
    /// sha256 of the sku (the item's id)
    pub sku: HashSha2256,
    pub signature: SignatureEd25519,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct FileWrongItem {
    pub policy_id: u64,
    pub order: HashSha2256,
    /// what the shop agreed to ship
    pub cart: SkuNote,
    /// what the shop says it shipped
    pub delivery: SkuNote,
}

pub const WRONG_ITEM_REASON: [u8; 32] = *b"kuasa-cover-v8:parametric-WI10:1";

/// The bytes the shop signs: `tag` ‖ order ‖ sku.
pub fn sku_message(tag: &[u8], order: &HashSha2256, sku: &HashSha2256) -> Vec<u8> {
    let mut m = tag.to_vec();
    m.extend_from_slice(&order.0);
    m.extend_from_slice(&sku.0);
    m
}

/// v8: anyone files a wrong-item claim (WI10). The contract reads the order's receipt from registry v2, checks the
/// shop signed both the cart and the delivery under its listed key, and assesses it when what was shipped is not
/// what was agreed. From here it is a parametric claim (veto inside the window, `finalizeParametric` after).
#[receive(contract = "kuasa_cover", name = "fileWrongItem", parameter = "FileWrongItem", return_value = "u64", error = "Error", mutable, enable_logger, crypto_primitives)]
fn file_wrong_item(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger, crypto: &impl HasCryptoPrimitives) -> CResult<u64> {
    let by = sender_account(ctx)?;
    let p: FileWrongItem = ctx.parameter_cursor().get()?;
    let policy = host.state().policies.get(&p.policy_id).ok_or(Error::NotFound)?.clone();
    ensure!(policy.kind == PolicyKind::Period, Error::InvalidParams);
    let r = read_receipt(host, policy.mandate, p.order)?;
    ensure!(host.state().merchants.contains(&r.recorder) && r.recorder != policy.holder && r.recorder != policy.agent_payer, Error::UnlistedMerchant);
    ensure!(r.key == policy.mandate && r.amount > 0 && policy.valid_from <= r.at && r.at <= policy.valid_until, Error::InvalidParams);
    let key = host.state().merchant_keys.get(&r.recorder).map(|k| *k).ok_or(Error::UnlistedMerchant)?;
    let cart = sku_message(b"kuasa-cart:v1", &p.order, &p.cart.sku);
    let delivery = sku_message(b"kuasa-delivery:v1", &p.order, &p.delivery.sku);
    ensure!(
        p.cart.sku != p.delivery.sku
            && crypto.verify_ed25519_signature(key, p.cart.signature, &cart)
            && crypto.verify_ed25519_signature(key, p.delivery.signature, &delivery),
        Error::NotAWrongItem
    );
    ensure!(!host.state().parametric_orders.contains(&(policy.mandate, p.order)), Error::OrderAlreadyClaimed);
    let evidence = crypto.hash_sha2_256(&delivery);
    let claim = FileClaim { policy_id: p.policy_id, kind: ClaimKind::WrongItem, amount: r.amount, evidence, orders: vec![p.order] };
    let id = file(ctx, host, logger, claim, policy.agent_payer)?;
    let reason = HashSha2256(WRONG_ITEM_REASON);
    let now = ctx.metadata().slot_time();
    let state = host.state_mut();
    let _ = state.filed_for.insert(id);
    let _ = state.parametric.insert(id, by);
    let _ = state.parametric_orders.insert((policy.mandate, p.order));
    state.claims.get_mut(&id).ok_or(Error::NotFound)?.status = ClaimStatus::Assessed { ok: true, reason };
    let _ = state.assessed_at.insert(id, now);
    logger.log(&Event::ClaimAssessed { claim_id: id, ok: true, reason })?;
    logger.log(&Event::WrongItemFiled { claim_id: id, policy_id: p.policy_id, by, order: p.order, amount: r.amount })?;
    Ok(id)
}

// ---------------------------------------------------------------------------------------------------------------
// v7: DVM escalation, weighted by capital proven against the anchored reserves root
// ---------------------------------------------------------------------------------------------------------------

#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct VoteRules {
    pub commit_ms: u64,
    pub reveal_ms: u64,
    /// share of the snapshot total (basis points) that must reveal for the vote to decide
    pub quorum_bps: u16,
}

#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct Vote {
    pub root: HashSha2256,
    pub total: u64,
    pub commit_end: Timestamp,
    pub reveal_end: Timestamp,
    pub quorum_bps: u16,
    pub yes: u64,
    pub no: u64,
    pub resolved: bool,
    /// resolved with quorum: the claim was decided by the vote
    pub decided: bool,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct CommitVote {
    pub claim_id: u64,
    /// sha256(approve as 1 byte ‖ salt ‖ voter account bytes)
    pub commitment: HashSha2256,
}

#[derive(Serialize, SchemaType, Clone, Copy, Debug)]
pub struct ProofStep {
    pub hash: HashSha2256,
    pub sum: u64,
    /// the sibling is on the left
    pub left: bool,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct RevealVote {
    pub claim_id: u64,
    pub approve: bool,
    pub salt: HashSha2256,
    /// the voter's balance in the snapshot ledger (its leaf) and the path to the root
    pub balance: u64,
    pub path: Vec<ProofStep>,
}

/// v7: the operator sets the vote rules (copied into each vote when it starts). Bounds keep a vote meaningful.
#[receive(contract = "kuasa_cover", name = "setVoteRules", parameter = "VoteRules", error = "Error", mutable)]
fn set_vote_rules(ctx: &ReceiveContext, host: &mut Host<State>) -> CResult<()> {
    only_operator(ctx, host)?;
    let r: VoteRules = ctx.parameter_cursor().get()?;
    ensure!(r.commit_ms >= 60_000 && r.reveal_ms >= 60_000 && r.commit_ms <= 30 * 86_400_000 && r.reveal_ms <= 30 * 86_400_000, Error::InvalidParams);
    ensure!((1_000..=10_000).contains(&r.quorum_bps), Error::InvalidParams);
    host.state_mut().vote_rules = r;
    Ok(())
}

#[receive(contract = "kuasa_cover", name = "voteRules", return_value = "VoteRules", error = "Error")]
fn view_vote_rules(_ctx: &ReceiveContext, host: &Host<State>) -> CResult<VoteRules> {
    Ok(host.state().vote_rules)
}

#[receive(contract = "kuasa_cover", name = "vote", parameter = "u64", return_value = "Option<Vote>", error = "Error")]
fn view_vote(ctx: &ReceiveContext, host: &Host<State>) -> CResult<Option<Vote>> {
    let id: u64 = ctx.parameter_cursor().get()?;
    Ok(host.state().votes.get(&id).map(|v| *v))
}

/// v7: anyone opens the vote on a claim whose escalation game ended (where v6 left it to a human at the insurer).
#[receive(contract = "kuasa_cover", name = "startVote", parameter = "u64", error = "Error", mutable, enable_logger)]
fn start_vote(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    ensure!(host.state().votes.get(&id).is_none(), Error::VoteOpen);
    ensure!(matches!(host.state().claims.get(&id).ok_or(Error::NotFound)?.status, ClaimStatus::Assessed { ok: true, .. }), Error::WrongStatus);
    let ended = host.state().disputes.get(&id).map(|d| d.round >= MAX_ROUNDS || d.moves as usize >= MAX_OBJECTIONS).unwrap_or(false);
    ensure!(ended, Error::WrongStatus);
    let anchor = host.state().reserves.ok_or(Error::NoReserves)?;
    ensure!(anchor.sum > 0, Error::NoReserves);
    let r = host.state().vote_rules;
    let now = ctx.metadata().slot_time();
    let commit_end = now.checked_add(Duration::from_millis(r.commit_ms)).ok_or(Error::InvalidParams)?;
    let reveal_end = commit_end.checked_add(Duration::from_millis(r.reveal_ms)).ok_or(Error::InvalidParams)?;
    let v = Vote { root: anchor.root, total: anchor.sum, commit_end, reveal_end, quorum_bps: r.quorum_bps, yes: 0, no: 0, resolved: false, decided: false };
    let _ = host.state_mut().votes.insert(id, v);
    logger.log(&Event::VoteStarted { claim_id: id, root: anchor.root, total: anchor.sum, commit_end, reveal_end })?;
    Ok(())
}

/// Parties to a claim: the operator, the pool that pays it, the claimant, the policy holder, the agent, and every account
/// with a bond on it.
fn is_party(host: &Host<State>, id: u64, a: AccountAddress) -> CResult<bool> {
    let s = host.state();
    let c = s.claims.get(&id).ok_or(Error::NotFound)?;
    let p = s.policies.get(&c.policy_id).ok_or(Error::NotFound)?;
    Ok(a == s.operator || a == s.bond_rules.pool || a == c.claimant || a == p.holder || a == p.agent_payer || has_bond(&s.objection_bonds, id, a) || has_bond(&s.counter_bonds, id, a))
}

#[receive(contract = "kuasa_cover", name = "commitVote", parameter = "CommitVote", error = "Error", mutable, enable_logger)]
fn commit_vote(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    let by = sender_account(ctx)?;
    let p: CommitVote = ctx.parameter_cursor().get()?;
    let v = *host.state().votes.get(&p.claim_id).ok_or(Error::NoVote)?;
    ensure!(ctx.metadata().slot_time() < v.commit_end, Error::NoVote);
    ensure!(!is_party(host, p.claim_id, by)?, Error::NotVoter);
    ensure!(host.state().vote_commits.get(&(p.claim_id, by)).is_none(), Error::NotVoter);
    let _ = host.state_mut().vote_commits.insert((p.claim_id, by), p.commitment);
    logger.log(&Event::VoteCommitted { claim_id: p.claim_id, by })?;
    Ok(())
}

/// The commitment a voter publishes: sha256(approve ‖ salt ‖ account), so a commitment cannot be copied by another account.
pub fn commitment_of(crypto: &impl HasCryptoPrimitives, approve: bool, salt: &HashSha2256, by: &AccountAddress) -> HashSha2256 {
    let mut b = [0u8; 65];
    b[0] = approve as u8;
    b[1..33].copy_from_slice(&salt.0);
    b[33..].copy_from_slice(&by.0);
    crypto.hash_sha2_256(&b)
}

#[receive(contract = "kuasa_cover", name = "revealVote", parameter = "RevealVote", error = "Error", mutable, enable_logger, crypto_primitives)]
fn reveal_vote(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger, crypto: &impl HasCryptoPrimitives) -> CResult<()> {
    let by = sender_account(ctx)?;
    let p: RevealVote = ctx.parameter_cursor().get()?;
    let mut v = *host.state().votes.get(&p.claim_id).ok_or(Error::NoVote)?;
    let now = ctx.metadata().slot_time();
    ensure!(now >= v.commit_end && now < v.reveal_end, Error::NoVote);
    ensure!(!host.state().vote_revealed.contains(&(p.claim_id, by)), Error::NotVoter);
    let committed = *host.state().vote_commits.get(&(p.claim_id, by)).ok_or(Error::NotVoter)?;
    ensure!(commitment_of(crypto, p.approve, &p.salt, &by) == committed, Error::BadProof);
    ensure!(p.balance > 0 && p.path.len() <= 32, Error::BadProof);
    ensure!(sum_root(crypto, &by, p.balance, &p.path).map(|(h, s)| h == v.root && s == v.total).unwrap_or(false), Error::BadProof);
    if p.approve { v.yes = v.yes.saturating_add(p.balance) } else { v.no = v.no.saturating_add(p.balance) }
    let _ = host.state_mut().votes.insert(p.claim_id, v);
    let _ = host.state_mut().vote_revealed.insert((p.claim_id, by));
    logger.log(&Event::VoteRevealed { claim_id: p.claim_id, by, approve: p.approve, weight: p.balance })?;
    Ok(())
}

/// v7: after the reveal, anyone resolves the vote. With quorum the stake majority decides the claim (a tie rejects);
/// without it the claim goes back to a human (`decideClaim`).
#[receive(contract = "kuasa_cover", name = "resolveVote", parameter = "u64", error = "Error", mutable, enable_logger)]
fn resolve_vote(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> CResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let mut v = *host.state().votes.get(&id).ok_or(Error::NoVote)?;
    let now = ctx.metadata().slot_time();
    ensure!(!v.resolved && now >= v.reveal_end, Error::NoVote);
    let turnout = (v.yes as u128) + (v.no as u128);
    v.decided = turnout * 10_000 >= (v.total as u128) * (v.quorum_bps as u128);
    v.resolved = true;
    let approve = v.yes > v.no;
    let _ = host.state_mut().votes.insert(id, v);
    logger.log(&Event::VoteResolved { claim_id: id, yes: v.yes, no: v.no, decided: v.decided, approve })?;
    if v.decided {
        decide(host, logger, now, DecideParams { claim_id: id, approve })?;
    }
    Ok(())
}

// The reserves tree of the insurer service (packages/insurer/src/reserves.ts), rebuilt here byte for byte:
// leaf = sha256("leaf:<base58 account>:<balance>"), node = sha256("node:<hex l>:<sum l>:<hex r>:<sum r>").

const B58: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Concordium's base58check form of an account address (version byte 1, 4-byte double-sha256 checksum).
pub fn account_b58(crypto: &impl HasCryptoPrimitives, a: &AccountAddress) -> Vec<u8> {
    let mut raw = [0u8; 37];
    raw[0] = 1;
    raw[1..33].copy_from_slice(&a.0);
    let check = crypto.hash_sha2_256(&crypto.hash_sha2_256(&raw[..33]).0);
    raw[33..].copy_from_slice(&check.0[..4]);
    let mut digits: Vec<u8> = Vec::new(); // base58 digits, least significant first
    for &byte in raw.iter() {
        let mut carry = byte as u32;
        for d in digits.iter_mut() {
            carry += (*d as u32) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let zeros = raw.iter().take_while(|&&b| b == 0).count();
    let mut out = Vec::with_capacity(zeros + digits.len());
    out.extend(core::iter::repeat(b'1').take(zeros));
    out.extend(digits.iter().rev().map(|&d| B58[d as usize]));
    out
}

fn push_dec(out: &mut Vec<u8>, mut n: u64) {
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 { break; }
    }
    out.extend_from_slice(&buf[i..]);
}

fn push_hex(out: &mut Vec<u8>, h: &HashSha2256) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for b in h.0.iter() {
        out.push(HEX[(b >> 4) as usize]);
        out.push(HEX[(b & 15) as usize]);
    }
}

/// The root (hash, total) a leaf and its path lead to; None if a sum overflows.
pub fn sum_root(crypto: &impl HasCryptoPrimitives, who: &AccountAddress, balance: u64, path: &[ProofStep]) -> Option<(HashSha2256, u64)> {
    let mut msg = b"leaf:".to_vec();
    msg.extend(account_b58(crypto, who));
    msg.push(b':');
    push_dec(&mut msg, balance);
    let (mut h, mut s) = (crypto.hash_sha2_256(&msg), balance);
    for step in path {
        let ((lh, ls), (rh, rs)) = if step.left { ((step.hash, step.sum), (h, s)) } else { ((h, s), (step.hash, step.sum)) };
        let mut m = b"node:".to_vec();
        push_hex(&mut m, &lh);
        m.push(b':');
        push_dec(&mut m, ls);
        m.push(b':');
        push_hex(&mut m, &rh);
        m.push(b':');
        push_dec(&mut m, rs);
        h = crypto.hash_sha2_256(&m);
        s = ls.checked_add(rs)?;
    }
    Some((h, s))
}
