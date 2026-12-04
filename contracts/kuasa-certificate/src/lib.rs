//! Kuasa Cover certificates: one CIS-2 token per policy, held by the insured agent's payer account for as
//! long as the policy is live. Nothing is minted or burned by hand: `balanceOf` reads the policy from the
//! kuasa-cover contract on every call, so a cancelled or expired policy shows 0 at once, and a wallet or
//! explorer that speaks CIS-2 shows "insured" without asking Kuasa. `announce` and `retire` only log the
//! CIS-2 mint and burn events, so indexers list them.
//!
//! v2: a certificate is transferable by its holder (or the holder's CIS-2 operator), like a warranty that
//! moves with the goods: it starts with the agent payer, `transfer` moves it, and it still lapses with its
//! policy. Token ids with the top bit set (`TRANCHE_BIT`) are fungible tranche shares: the contract owner (the
//! account that created the instance, the insurer) mints and burns them to represent junior-tranche capital
//! positions, and holders transfer them like any CIS-2 token.
#![cfg_attr(target_arch = "wasm32", no_std)]
use concordium_cis2::*;
use concordium_std::*;

pub type ContractTokenId = TokenIdU64;
/// v2: u64 (was u8) so tranche shares fit; CIS-2 amounts are LEB128 on the wire, so a certificate's 0/1 reads the same.
pub type ContractTokenAmount = TokenAmountU64;

/// Token ids at or above this are tranche shares; below it, a certificate for the policy with that id.
pub const TRANCHE_BIT: u64 = 1 << 63;
pub fn is_tranche(id: &ContractTokenId) -> bool { id.0 & TRANCHE_BIT != 0 }

#[derive(Serialize, SchemaType)]
pub struct InitParams {
    /// The kuasa-cover contract whose policies these certificates mirror.
    pub cover: ContractAddress,
    /// CIS-2 metadata for every certificate (name, description, image).
    pub metadata_url: String,
}

/// v2, owner only: mint tranche shares. `metadata_url` is required the first time a tranche is minted and
/// replaces its metadata when given later.
#[derive(Serialize, SchemaType)]
pub struct MintParams {
    pub token_id: ContractTokenId,
    pub amount: ContractTokenAmount,
    pub owner: Address,
    pub metadata_url: Option<String>,
}

/// v2, owner only: burn tranche shares from a holder (redemption, or a loss written down).
#[derive(Serialize, SchemaType)]
pub struct BurnParams {
    pub token_id: ContractTokenId,
    pub amount: ContractTokenAmount,
    pub owner: Address,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S: HasStateApi = StateApi> {
    cover: ContractAddress,
    metadata_url: String,
    /// policies whose mint event was logged (so indexers see each certificate once)
    announced: StateSet<u64, S>,
    /// v2: may mint and burn tranche shares
    owner: AccountAddress,
    /// v2: certificates moved away from the agent payer (policy id -> holder)
    cert_holders: StateMap<u64, Address, S>,
    /// v2: (owner, operator)
    operators: StateSet<(Address, Address), S>,
    /// v2: tranche shares (token id, holder) -> amount, and each tranche's metadata
    balances: StateMap<(u64, Address), u64, S>,
    tranches: StateMap<u64, String, S>,
}

/// kuasa-cover's `policy` view, mirrored for reading only (same wire format).
#[derive(Deserial)]
pub struct CoverMandateKey { pub owner: AccountAddress, pub id: HashSha2256 }
#[derive(Deserial)]
pub enum CoverPolicyKind { Period, Order(HashSha2256) }
#[derive(Deserial, PartialEq, Eq)]
pub enum CoverPolicyStatus { Active, Cancelled }
#[derive(Deserial)]
pub struct CoverPolicy {
    pub holder: AccountAddress,
    pub agent_payer: AccountAddress,
    pub agent_token: String,
    pub mandate: CoverMandateKey,
    pub kind: CoverPolicyKind,
    pub limit: u64,
    pub deductible: u64,
    pub premium: u64,
    pub premium_tx: HashSha2256,
    pub valid_from: Timestamp,
    pub valid_until: Timestamp,
    pub paid_out: u64,
    pub status: CoverPolicyStatus,
}

#[derive(Serialize, SchemaType, Debug, PartialEq, Eq, Reject)]
pub enum CustomError {
    #[from(ParseError)]
    ParseParams,
    #[from(LogError)]
    Log,
    CoverUnreadable,
    /// v1 only (certificates are transferable since v2); kept so the error codes stay put
    NotTransferable,
    NotLive,
    StillLive,
    AlreadyAnnounced,
    NotAnnounced,
    /// v2: the receiving contract's onReceivingCIS2 hook failed
    ReceiverRejected,
    Overflow,
    /// v2: a certificate is a single token: amounts are 0 or 1
    NotACertificateAmount,
}
pub type ContractError = Cis2Error<CustomError>;
pub type ContractResult<A> = Result<A, ContractError>;
impl From<CustomError> for ContractError { fn from(e: CustomError) -> Self { Cis2Error::Custom(e) } }

#[init(contract = "kuasa_certificate", parameter = "InitParams")]
fn init(ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    let p: InitParams = ctx.parameter_cursor().get()?;
    Ok(State {
        cover: p.cover,
        metadata_url: p.metadata_url,
        announced: state_builder.new_set(),
        owner: ctx.init_origin(),
        cert_holders: state_builder.new_map(),
        operators: state_builder.new_set(),
        balances: state_builder.new_map(),
        tranches: state_builder.new_map(),
    })
}

fn read_policy(host: &Host<State>, policy_id: u64) -> ContractResult<Option<CoverPolicy>> {
    let mut rv = host
        .invoke_contract_read_only(&host.state().cover, &policy_id, EntrypointName::new_unchecked("policy"), Amount::zero())
        .map_err(|_| CustomError::CoverUnreadable)?
        .ok_or(CustomError::CoverUnreadable)?;
    Ok(rv.get().map_err(|_| CustomError::CoverUnreadable)?)
}

/// Who holds a certificate: whoever it was transferred to last, else the policy's agent payer.
fn cert_holder(host: &Host<State>, policy_id: u64, payer: AccountAddress) -> Address {
    host.state().cert_holders.get(&policy_id).map(|a| *a).unwrap_or(Address::Account(payer))
}

/// The holder of a live policy's certificate, or None (no such policy, cancelled, expired or limit used up).
fn live_holder(host: &Host<State>, now: Timestamp, policy_id: u64) -> ContractResult<Option<Address>> {
    let p = read_policy(host, policy_id)?;
    Ok(p.filter(|p| p.status == CoverPolicyStatus::Active && p.valid_until > now && p.paid_out < p.limit).map(|p| cert_holder(host, policy_id, p.agent_payer)))
}

fn token_u64(t: &ContractTokenId) -> u64 { t.0 }

fn tranche_balance(host: &Host<State>, id: u64, who: Address) -> u64 { host.state().balances.get(&(id, who)).map(|b| *b).unwrap_or(0) }

#[receive(contract = "kuasa_certificate", name = "balanceOf", parameter = "BalanceOfQueryParams<ContractTokenId>", return_value = "BalanceOfQueryResponse<ContractTokenAmount>", error = "ContractError")]
fn balance_of(ctx: &ReceiveContext, host: &Host<State>) -> ContractResult<BalanceOfQueryResponse<ContractTokenAmount>> {
    let params: BalanceOfQueryParams<ContractTokenId> = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let mut out = Vec::with_capacity(params.queries.len());
    for q in params.queries {
        let id = token_u64(&q.token_id);
        let b = if is_tranche(&q.token_id) {
            ensure!(host.state().tranches.get(&id).is_some(), ContractError::InvalidTokenId);
            tranche_balance(host, id, q.address)
        } else {
            u64::from(live_holder(host, now, id)? == Some(q.address))
        };
        out.push(TokenAmountU64(b));
    }
    Ok(BalanceOfQueryResponse::from(out))
}

/// v2: CIS-2 transfer. A certificate (amount 0 or 1) moves only while its policy is live, from its holder; a
/// tranche share moves like any fungible token. The sender is the owner or one of its operators.
#[receive(contract = "kuasa_certificate", name = "transfer", parameter = "TransferParams<ContractTokenId, ContractTokenAmount>", error = "ContractError", mutable, enable_logger)]
fn transfer(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut impl HasLogger) -> ContractResult<()> {
    let TransferParams(transfers): TransferParams<ContractTokenId, ContractTokenAmount> = ctx.parameter_cursor().get()?;
    let sender = ctx.sender();
    let now = ctx.metadata().slot_time();
    for Transfer { token_id, amount, from, to, data } in transfers {
        ensure!(sender == from || host.state().operators.contains(&(from, sender)), ContractError::Unauthorized);
        let id = token_u64(&token_id);
        let to_addr = to.address();
        if is_tranche(&token_id) {
            ensure!(host.state().tranches.get(&id).is_some(), ContractError::InvalidTokenId);
            let have = tranche_balance(host, id, from);
            ensure!(have >= amount.0, ContractError::InsufficientFunds);
            if amount.0 > 0 && from != to_addr {
                let _ = host.state_mut().balances.insert((id, from), have - amount.0);
                let theirs = tranche_balance(host, id, to_addr).checked_add(amount.0).ok_or(CustomError::Overflow)?;
                let _ = host.state_mut().balances.insert((id, to_addr), theirs);
            }
        } else {
            ensure!(amount.0 <= 1, CustomError::NotACertificateAmount.into());
            let holder = live_holder(host, now, id)?;
            if amount.0 == 1 {
                ensure!(holder == Some(from), ContractError::InsufficientFunds);
                // first move of a certificate nobody announced yet: log its mint first, so indexers stay consistent
                if host.state_mut().announced.insert(id) {
                    logger.log(&Cis2Event::Mint(MintEvent { token_id, amount: TokenAmountU64(1), owner: from }))?;
                }
                let _ = host.state_mut().cert_holders.insert(id, to_addr);
            }
        }
        logger.log(&Cis2Event::Transfer(TransferEvent { token_id, amount, from, to: to_addr }))?;
        if let Receiver::Contract(address, function) = to {
            let parameter = OnReceivingCis2Params { token_id, amount, from, data };
            host.invoke_contract(&address, &parameter, function.as_entrypoint_name(), Amount::zero()).map_err(|_| CustomError::ReceiverRejected)?;
        }
    }
    Ok(())
}

/// v2: CIS-2 operators (for certificates and tranche shares alike).
#[receive(contract = "kuasa_certificate", name = "updateOperator", parameter = "UpdateOperatorParams", error = "ContractError", mutable, enable_logger)]
fn update_operator(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut impl HasLogger) -> ContractResult<()> {
    let UpdateOperatorParams(updates) = ctx.parameter_cursor().get()?;
    let owner = ctx.sender();
    for u in updates {
        match u.update {
            OperatorUpdate::Add => { let _ = host.state_mut().operators.insert((owner, u.operator)); }
            OperatorUpdate::Remove => { let _ = host.state_mut().operators.remove(&(owner, u.operator)); }
        }
        logger.log(&Cis2Event::<ContractTokenId, ContractTokenAmount>::UpdateOperator(UpdateOperatorEvent { owner, operator: u.operator, update: u.update }))?;
    }
    Ok(())
}

#[receive(contract = "kuasa_certificate", name = "operatorOf", parameter = "OperatorOfQueryParams", return_value = "OperatorOfQueryResponse", error = "ContractError")]
fn operator_of(ctx: &ReceiveContext, host: &Host<State>) -> ContractResult<OperatorOfQueryResponse> {
    let params: OperatorOfQueryParams = ctx.parameter_cursor().get()?;
    Ok(OperatorOfQueryResponse::from(params.queries.iter().map(|q| host.state().operators.contains(&(q.owner, q.address))).collect::<Vec<_>>()))
}

#[receive(contract = "kuasa_certificate", name = "tokenMetadata", parameter = "TokenMetadataQueryParams<ContractTokenId>", return_value = "TokenMetadataQueryResponse", error = "ContractError")]
fn token_metadata(ctx: &ReceiveContext, host: &Host<State>) -> ContractResult<TokenMetadataQueryResponse> {
    let params: TokenMetadataQueryParams<ContractTokenId> = ctx.parameter_cursor().get()?;
    let mut out = Vec::with_capacity(params.queries.len());
    for t in params.queries {
        let url = if is_tranche(&t) {
            host.state().tranches.get(&token_u64(&t)).map(|u| u.clone()).ok_or(ContractError::InvalidTokenId)?
        } else {
            host.state().metadata_url.clone()
        };
        out.push(MetadataUrl { url, hash: None });
    }
    Ok(TokenMetadataQueryResponse::from(out))
}

#[receive(contract = "kuasa_certificate", name = "supports", parameter = "SupportsQueryParams", return_value = "SupportsQueryResponse", error = "ContractError")]
fn supports(ctx: &ReceiveContext, _host: &Host<State>) -> ContractResult<SupportsQueryResponse> {
    let params: SupportsQueryParams = ctx.parameter_cursor().get()?;
    let ids = [CIS0_STANDARD_IDENTIFIER, CIS2_STANDARD_IDENTIFIER];
    Ok(SupportsQueryResponse::from(params.queries.into_iter().map(|q| if ids.contains(&q.as_standard_identifier()) { SupportResult::Support } else { SupportResult::NoSupport }).collect::<Vec<_>>()))
}

/// Anyone: log the CIS-2 mint of a live policy's certificate (once), so indexers and explorers list it.
#[receive(contract = "kuasa_certificate", name = "announce", parameter = "ContractTokenId", error = "ContractError", mutable, enable_logger)]
fn announce(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut impl HasLogger) -> ContractResult<()> {
    let token_id: ContractTokenId = ctx.parameter_cursor().get()?;
    ensure!(!is_tranche(&token_id), ContractError::InvalidTokenId);
    let holder = live_holder(host, ctx.metadata().slot_time(), token_u64(&token_id))?.ok_or(CustomError::NotLive)?;
    ensure!(host.state_mut().announced.insert(token_u64(&token_id)), CustomError::AlreadyAnnounced.into());
    logger.log(&Cis2Event::Mint(MintEvent { token_id, amount: TokenAmountU64(1), owner: holder }))?;
    logger.log(&Cis2Event::TokenMetadata::<ContractTokenId, ContractTokenAmount>(TokenMetadataEvent { token_id, metadata_url: MetadataUrl { url: host.state().metadata_url.clone(), hash: None } }))?;
    Ok(())
}

/// Anyone: once the policy is no longer live, log the burn so indexers stop listing the certificate.
#[receive(contract = "kuasa_certificate", name = "retire", parameter = "ContractTokenId", error = "ContractError", mutable, enable_logger)]
fn retire(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut impl HasLogger) -> ContractResult<()> {
    let token_id: ContractTokenId = ctx.parameter_cursor().get()?;
    let id = token_u64(&token_id);
    ensure!(!is_tranche(&token_id), ContractError::InvalidTokenId);
    ensure!(live_holder(host, ctx.metadata().slot_time(), id)?.is_none(), CustomError::StillLive.into());
    let payer = read_policy(host, id)?.map(|p| p.agent_payer).ok_or(CustomError::NotLive)?;
    let owner = cert_holder(host, id, payer);
    ensure!(host.state_mut().announced.remove(&id), CustomError::NotAnnounced.into());
    logger.log(&Cis2Event::Burn::<ContractTokenId, ContractTokenAmount>(BurnEvent { token_id, amount: TokenAmountU64(1), owner }))?;
    Ok(())
}

fn only_owner(ctx: &ReceiveContext, host: &Host<State>) -> ContractResult<()> {
    ensure!(ctx.sender() == Address::Account(host.state().owner), ContractError::Unauthorized);
    Ok(())
}

/// v2, owner only: mint tranche shares (token id with `TRANCHE_BIT` set).
#[receive(contract = "kuasa_certificate", name = "mint", parameter = "MintParams", error = "ContractError", mutable, enable_logger)]
fn mint(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut impl HasLogger) -> ContractResult<()> {
    only_owner(ctx, host)?;
    let p: MintParams = ctx.parameter_cursor().get()?;
    ensure!(is_tranche(&p.token_id), ContractError::InvalidTokenId);
    let id = token_u64(&p.token_id);
    if let Some(url) = p.metadata_url {
        let _ = host.state_mut().tranches.insert(id, url.clone());
        logger.log(&Cis2Event::TokenMetadata::<ContractTokenId, ContractTokenAmount>(TokenMetadataEvent { token_id: p.token_id, metadata_url: MetadataUrl { url, hash: None } }))?;
    }
    ensure!(host.state().tranches.get(&id).is_some(), ContractError::InvalidTokenId);
    let b = tranche_balance(host, id, p.owner).checked_add(p.amount.0).ok_or(CustomError::Overflow)?;
    let _ = host.state_mut().balances.insert((id, p.owner), b);
    logger.log(&Cis2Event::Mint(MintEvent { token_id: p.token_id, amount: p.amount, owner: p.owner }))?;
    Ok(())
}

/// v2, owner only: burn tranche shares from a holder.
#[receive(contract = "kuasa_certificate", name = "burn", parameter = "BurnParams", error = "ContractError", mutable, enable_logger)]
fn burn(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut impl HasLogger) -> ContractResult<()> {
    only_owner(ctx, host)?;
    let p: BurnParams = ctx.parameter_cursor().get()?;
    ensure!(is_tranche(&p.token_id) && host.state().tranches.get(&token_u64(&p.token_id)).is_some(), ContractError::InvalidTokenId);
    let id = token_u64(&p.token_id);
    let have = tranche_balance(host, id, p.owner);
    ensure!(have >= p.amount.0, ContractError::InsufficientFunds);
    let _ = host.state_mut().balances.insert((id, p.owner), have - p.amount.0);
    logger.log(&Cis2Event::Burn::<ContractTokenId, ContractTokenAmount>(BurnEvent { token_id: p.token_id, amount: p.amount, owner: p.owner }))?;
    Ok(())
}
