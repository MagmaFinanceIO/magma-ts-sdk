import { Transaction, TransactionObjectArgument } from '@mysten/sui/transactions'
import { SuiObjectResponse } from '@mysten/sui/jsonRpc'
import BN from 'bn.js'
import { get_price_x128_from_real_id, get_real_id, get_real_id_from_price_x128, get_storage_id_from_real_id } from '../math/almmPrice'
import Decimal from '../utils/decimal'
import { BinMath, MathUtil } from '../math'
import {
  EventBin,
  CreatePairParams,
  FetchBinsParams,
  ALMMSwapParams,
  EventPositionLiquidity,
  GetPositionLiquidityParams,
  EventPairLiquidity,
  GetPairLiquidityParams,
  FetchPairParams,
  EventPairParams,
  AlmmPoolInfo,
  AlmmBurnPositionParams,
  AlmmShrinkPosition,
  AlmmCollectRewardParams,
  AlmmCollectFeeParams,
  AlmmEventEarnedFees,
  AlmmRewardsParams,
  AlmmEventEarnedRewards,
  GetPairRewarderParams,
  AlmmEventPairRewardTypes,
  AlmmCreatePairAddLiquidityParams,
  AlmmPosition,
  AlmmPositionInfo,
  MintByStrategyParams,
  RaiseByStrategyParams,
  EventCreatePair,
  U64Amount,
} from '../types/almm'
import { DataPage, PaginationArgs } from '../types/sui'
import {
  CachedContent,
  cacheTime24h,
  cacheTime5min,
  extractStructTagFromType,
  getFutureTime,
  getMoveIdValue,
  getMoveTypeName,
  getObjectFields,
  getObjectOwner,
  getObjectType,
  TransactionUtil,
  unwrapMoveValue,
} from '../utils'
import { CLOCK_ADDRESS, AlmmScript, getPackagerConfigs, SuiResource, Rewarder } from '../types'
import { MagmaClmmSDK } from '../sdk'
import { IModule } from '../interfaces/IModule'
import { formatSimulationError } from './rpc/simulationAdapter'
import { AlmmStrategyCode, ClmmpoolsError, MathErrorCode, PositionErrorCode, TypesErrorCode } from '../errors/errors'

const U64_MAX_VALUE = BigInt('18446744073709551615')
const MAX_ALMM_REWARD_TOKENS = 3

function validateRewardCount(rewardsToken: readonly string[]): void {
  if (rewardsToken.length > MAX_ALMM_REWARD_TOKENS) {
    throw new ClmmpoolsError(
      `ALMM supports at most ${MAX_ALMM_REWARD_TOKENS} reward tokens; received ${rewardsToken.length}`,
      AlmmStrategyCode.InvalidParams
    )
  }
}

function normalizeU64Amount(value: U64Amount, fieldName: string): string {
  if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'bigint') {
    throw new ClmmpoolsError(`${fieldName} must be a number, string, or bigint`, MathErrorCode.InvalidCoinAmount)
  }

  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) {
    throw new ClmmpoolsError(`${fieldName} must be a non-negative safe integer when provided as a number`, MathErrorCode.InvalidCoinAmount)
  }

  if (typeof value === 'string' && !/^\d+$/.test(value)) {
    throw new ClmmpoolsError(`${fieldName} must be an unsigned integer`, MathErrorCode.InvalidCoinAmount)
  }

  let amount: bigint
  try {
    amount = BigInt(value)
  } catch {
    throw new ClmmpoolsError(`${fieldName} must be an unsigned integer`, MathErrorCode.InvalidCoinAmount)
  }

  if (amount < BigInt(0) || amount > U64_MAX_VALUE) {
    throw new ClmmpoolsError(`${fieldName} is outside the u64 range`, MathErrorCode.InvalidCoinAmount)
  }
  return amount.toString()
}

function normalizeU64Amounts(values: U64Amount[], fieldName: string): string[] {
  return values.map((value, index) => normalizeU64Amount(value, `${fieldName}[${index}]`))
}

function applyU64Slippage(amount: string, slippage: Decimal, fieldName: string): string {
  return normalizeU64Amount(new Decimal(amount).mul(slippage).toDecimalPlaces(0).toFixed(0), fieldName)
}

function simulationEventsByName(simulateRes: any, eventName: string): any[] {
  return (
    simulateRes.events?.filter((item: any) => {
      return extractStructTagFromType(item.type).name === eventName
    }) ?? []
  )
}

function requireSimulationEvents(simulateRes: any, eventName: string, context: string): any[] {
  const events = simulationEventsByName(simulateRes, eventName)
  if (events.length === 0) {
    throw new Error(`${context} simulation did not emit ${eventName}`)
  }
  return events
}

export class AlmmModule implements IModule {
  protected _sdk: MagmaClmmSDK

  private readonly _cache: Record<string, CachedContent> = {}

  constructor(sdk: MagmaClmmSDK) {
    this._sdk = sdk
  }

  get sdk() {
    return this._sdk
  }

  async getPools(paginationArgs: PaginationArgs = 'all', forceRefresh = false): Promise<EventCreatePair[]> {
    const { package_id } = this._sdk.sdkOptions.almm_pool

    const allPools: EventCreatePair[] = []
    const cacheKey = `${package_id}_getInitCreatePairEvent`
    const cacheData = this.getCache<EventCreatePair[]>(cacheKey, forceRefresh)

    if (cacheData !== undefined) {
      allPools.push(...cacheData)
    }

    if (allPools.length === 0) {
      try {
        const moveEventType = `${package_id}::almm_pair::EventCreatePair`
        const objects = await this._sdk.fullClient.queryEventsByPage({ MoveEventType: moveEventType }, paginationArgs)
        const dataPage: DataPage<EventCreatePair> = {
          data: [],
          hasNextPage: false,
        }

        dataPage.hasNextPage = objects.hasNextPage
        dataPage.nextCursor = objects.nextCursor

        objects.data.forEach((object: any) => {
          const fields = object.parsedJson
          if (fields) {
            allPools.push(fields)
          }
        })

        this.updateCache(cacheKey, allPools, cacheTime24h)
      } catch (error) {
        console.log('getCreatePairEvents', error)
      }
    }
    return allPools
  }

  async getPoolInfo(pools: string[], forceRefresh = true): Promise<AlmmPoolInfo[]> {
    const cachePoolList: AlmmPoolInfo[] = []
    pools = pools.filter((poolID) => {
      const cacheData = this.getCache<AlmmPoolInfo>(`${poolID}_getPoolObject`, forceRefresh)
      if (cacheData !== undefined) {
        cachePoolList.push(cacheData)
        return false
      }
      return true
    })
    const objects = await this._sdk.fullClient.batchGetObjects(pools, { showContent: true })

    const poolList: AlmmPoolInfo[] = []
    objects.forEach((obj) => {
      if (obj.error != null || obj.data?.content?.dataType !== 'moveObject') {
        throw new ClmmpoolsError(`Invalid objects. error: ${obj.error}`, TypesErrorCode.InvalidType)
      }

      const fields = getObjectFields(obj)
      const rewardManager = unwrapMoveValue(fields.rewarder_manager)
      const paramsFields = unwrapMoveValue(fields.params)

      const rewarders: Rewarder[] = []
      ;(rewardManager?.rewarders ?? []).forEach((rawItem: any) => {
        const item = unwrapMoveValue(rawItem)
        const { emissions_per_second } = item
        const emissionSeconds = MathUtil.fromX64(new BN(emissions_per_second))
        const emissionsEveryDay = Math.floor(emissionSeconds.toNumber() * 60 * 60 * 24)

        rewarders.push({
          emissions_per_second,
          coinAddress: extractStructTagFromType(getMoveTypeName(item.reward_coin)).source_address,
          growth_global: item.growth_global,
          emissionsEveryDay,
        })
      })

      const poolId = getMoveIdValue(fields.id) || obj.data.objectId
      const binStep = Number(fields.bin_step)
      const baseFactor = Number(paramsFields.base_factor)
      const activeIndex = Number(paramsFields.active_index)
      const poolInfo: AlmmPoolInfo = {
        pool_id: poolId,
        bin_step: binStep,
        coin_a: getMoveTypeName(fields.x),
        coin_b: getMoveTypeName(fields.y),
        base_factor: baseFactor,
        base_fee: (baseFactor * binStep) / 1e9,
        active_index: activeIndex,
        real_bin_id: get_real_id(activeIndex),
        coinAmountA: fields.reserve_x,
        coinAmountB: fields.reserve_y,
        liquidity: fields.liquidity,
        rewarder_infos: rewarders,
        params: paramsFields,
      }
      poolList.push(poolInfo)
      this.updateCache(`${poolId}_getPoolObject`, poolInfo, cacheTime24h)
    })

    return [...cachePoolList, ...poolList]
  }

  // eg: fetch pool active_index
  async fetchPairParams(params: FetchPairParams): Promise<EventPairParams> {
    const tx = new Transaction()
    const { integrate, simulationAccount } = this.sdk.sdkOptions

    const typeArguments = [params.coinTypeA, params.coinTypeB]
    const args = [tx.object(params.pair)]

    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::fetch_pair_params`,
      arguments: args,
      typeArguments,
    })

    const simulateRes = await this.sdk.fullClient.devInspectTransactionBlock({
      transactionBlock: tx,
      sender: simulationAccount.address,
    })

    if (simulateRes.error != null) {
      throw new Error(`fetchPairParams error code: ${formatSimulationError(simulateRes.error)}`)
    }

    const [pairParamsEvent] = requireSimulationEvents(simulateRes, 'EventPairParams', 'fetchPairParams')
    const res = pairParamsEvent.parsedBcs.params

    return res
  }

  // NOTE: x, y should be sorted
  async createPairPayload(params: CreatePairParams): Promise<Transaction> {
    const storage_id = get_storage_id_from_real_id(
      BinMath.getBinIdFromPrice(params.priceTokenBPerTokenA, params.bin_step, params.coinADecimal, params.coinBDecimal)
    )

    const tx = new Transaction()
    tx.setSender(this.sdk.senderAddress)

    const { clmm_pool, almm_pool, integrate } = this.sdk.sdkOptions
    const { global_config_id } = getPackagerConfigs(clmm_pool)
    const almmConfig = getPackagerConfigs(almm_pool)

    const typeArguments = [params.coinTypeA, params.coinTypeB]
    const args = [
      tx.object(almmConfig.factory),
      tx.object(global_config_id),
      tx.pure.u64(params.base_fee),
      tx.pure.u16(params.bin_step),
      tx.pure.u32(storage_id),
      tx.object(CLOCK_ADDRESS),
    ]

    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::create_pair`,
      typeArguments,
      arguments: args,
    })
    return tx
  }

  async mintByStrategy(params: MintByStrategyParams, tx = new Transaction()): Promise<Transaction> {
    const amountATotal = normalizeU64Amount(params.amountATotal, 'amountATotal')
    const amountBTotal = normalizeU64Amount(params.amountBTotal, 'amountBTotal')
    let minBin = params.min_bin
    let maxBin = params.max_bin
    if (
      params.fixCoinA &&
      params.fixCoinB &&
      (amountATotal === '0' || amountBTotal === '0') &&
      params.active_bin < maxBin &&
      params.active_bin > minBin
    ) {
      if (BigInt(amountATotal) > BigInt(0)) {
        minBin = params.active_bin
      } else if (BigInt(amountBTotal) > BigInt(0)) {
        maxBin = params.active_bin
      }
    }

    const slippage = new Decimal(params.slippage)
    const lowerSlippage = new Decimal(1).sub(slippage.div(10000))
    const upperSlippage = new Decimal(1).plus(slippage.div(10000))
    tx.setSender(this.sdk.senderAddress)

    const { almm_pool, integrate } = this.sdk.sdkOptions
    const almmConfig = getPackagerConfigs(almm_pool)
    const price = get_price_x128_from_real_id(params.active_bin, params.bin_step)
    const activeMin = get_storage_id_from_real_id(
      get_real_id_from_price_x128(new Decimal(price).mul(lowerSlippage).toDecimalPlaces(0).toFixed(0), params.bin_step)
    )
    const activeMax = get_storage_id_from_real_id(
      get_real_id_from_price_x128(new Decimal(price).mul(upperSlippage).toDecimalPlaces(0).toFixed(0), params.bin_step)
    )
    const allCoins = await this._sdk.getOwnerCoinAssetsForTypes(this._sdk.senderAddress, [params.coinTypeA, params.coinTypeB])

    let fixedAmountA = amountATotal
    let fixedAmountB = amountBTotal
    let amountMin = '0'
    let amountMax = '0'
    let coinA: TransactionObjectArgument
    let coinB: TransactionObjectArgument
    if (params.fixCoinA && params.fixCoinB) {
      coinA =
        params.coin_object_id_a ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountATotal), params.coinTypeA, false, true).targetCoin
      coinB =
        params.coin_object_id_b ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountBTotal), params.coinTypeB, false, true).targetCoin
    } else if (params.fixCoinA) {
      coinA =
        params.coin_object_id_a ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountATotal), params.coinTypeA, false, true).targetCoin
      amountMin = applyU64Slippage(amountBTotal, lowerSlippage, 'amountMin')
      amountMax = applyU64Slippage(amountBTotal, upperSlippage, 'amountMax')
      coinB =
        params.coin_object_id_b ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountMax), params.coinTypeB, false, true).targetCoin
      fixedAmountB = '0'
    } else if (params.fixCoinB) {
      coinB =
        params.coin_object_id_b ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountBTotal), params.coinTypeB, false, true).targetCoin
      amountMin = applyU64Slippage(amountATotal, lowerSlippage, 'amountMin')
      amountMax = applyU64Slippage(amountATotal, upperSlippage, 'amountMax')
      coinA =
        params.coin_object_id_a ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountMax), params.coinTypeA, false, true).targetCoin
      fixedAmountA = '0'
    } else {
      throw new ClmmpoolsError('Either fixCoinA or fixCoinB must be true', TypesErrorCode.InvalidType)
    }

    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::mint_by_strategy`,
      typeArguments: [params.coinTypeA, params.coinTypeB],
      arguments: [
        tx.object(params.pair),
        tx.object(almmConfig.factory),
        coinA,
        coinB,
        tx.pure.bool(params.fixCoinA),
        tx.pure.u64(fixedAmountA),
        tx.pure.bool(params.fixCoinB),
        tx.pure.u64(fixedAmountB),
        tx.pure.u8(params.strategy),
        tx.pure.u32(get_storage_id_from_real_id(minBin)),
        tx.pure.u32(get_storage_id_from_real_id(maxBin)),
        tx.pure.u32(activeMin),
        tx.pure.u32(activeMax),
        tx.pure.u64(amountMin),
        tx.pure.u64(amountMax),
        tx.object(CLOCK_ADDRESS),
      ],
    })
    return tx
  }

  async addLiquidityByStrategy(params: RaiseByStrategyParams, tx = new Transaction()): Promise<Transaction> {
    validateRewardCount(params.rewards_token)
    return this.raisePositionByStrategy(params, tx, params.rewards_token.length > 0)
  }

  private async raisePositionByStrategy(params: RaiseByStrategyParams, tx: Transaction, includeRewards: boolean): Promise<Transaction> {
    const amountATotal = normalizeU64Amount(params.amountATotal, 'amountATotal')
    const amountBTotal = normalizeU64Amount(params.amountBTotal, 'amountBTotal')
    const slippage = new Decimal(params.slippage)
    const lowerSlippage = new Decimal(1).sub(slippage.div(10000))
    const upperSlippage = new Decimal(1).plus(slippage.div(10000))
    tx.setSender(this.sdk.senderAddress)

    const { almm_pool, integrate } = this.sdk.sdkOptions
    const almmConfig = getPackagerConfigs(almm_pool)
    const price = get_price_x128_from_real_id(params.active_bin, params.bin_step)
    const activeMin = get_storage_id_from_real_id(
      get_real_id_from_price_x128(new Decimal(price).mul(lowerSlippage).toDecimalPlaces(0).toFixed(0), params.bin_step)
    )
    const activeMax = get_storage_id_from_real_id(
      get_real_id_from_price_x128(new Decimal(price).mul(upperSlippage).toDecimalPlaces(0).toFixed(0), params.bin_step)
    )
    const allCoins = await this._sdk.getOwnerCoinAssetsForTypes(this._sdk.senderAddress, [params.coinTypeA, params.coinTypeB])

    let fixedAmountA = amountATotal
    let fixedAmountB = amountBTotal
    let amountMin = '0'
    let amountMax = '0'
    let coinA: TransactionObjectArgument
    let coinB: TransactionObjectArgument
    if (params.fixCoinA && params.fixCoinB) {
      coinA =
        params.coin_object_id_a ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountATotal), params.coinTypeA, false, true).targetCoin
      coinB =
        params.coin_object_id_b ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountBTotal), params.coinTypeB, false, true).targetCoin
    } else if (params.fixCoinA) {
      coinA =
        params.coin_object_id_a ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountATotal), params.coinTypeA, false, true).targetCoin
      amountMin = applyU64Slippage(amountBTotal, lowerSlippage, 'amountMin')
      amountMax = applyU64Slippage(amountBTotal, upperSlippage, 'amountMax')
      coinB =
        params.coin_object_id_b ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountMax), params.coinTypeB, false, true).targetCoin
      fixedAmountB = '0'
    } else if (params.fixCoinB) {
      coinB =
        params.coin_object_id_b ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountBTotal), params.coinTypeB, false, true).targetCoin
      amountMin = applyU64Slippage(amountATotal, lowerSlippage, 'amountMin')
      amountMax = applyU64Slippage(amountATotal, upperSlippage, 'amountMax')
      coinA =
        params.coin_object_id_a ??
        TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(amountMax), params.coinTypeA, false, true).targetCoin
      fixedAmountA = '0'
    } else {
      throw new ClmmpoolsError('Either fixCoinA or fixCoinB must be true', TypesErrorCode.InvalidType)
    }

    const argumentsList = [
      tx.object(params.pair),
      tx.object(almmConfig.factory),
      ...(includeRewards ? [tx.object(almmConfig.rewarder_global_vault)] : []),
      tx.object(params.positionId),
      coinA,
      coinB,
      tx.pure.bool(params.fixCoinA),
      tx.pure.u64(fixedAmountA),
      tx.pure.bool(params.fixCoinB),
      tx.pure.u64(fixedAmountB),
      tx.pure.u8(params.strategy),
      tx.pure.u32(activeMin),
      tx.pure.u32(activeMax),
      tx.pure.u64(amountMin),
      tx.pure.u64(amountMax),
      tx.object(CLOCK_ADDRESS),
    ]
    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::${
        includeRewards ? `raise_by_strategy_${params.rewards_token.length}` : 'raise_by_strategy'
      }`,
      typeArguments: [params.coinTypeA, params.coinTypeB, ...(includeRewards ? params.rewards_token : [])],
      arguments: argumentsList,
    })
    return tx
  }

  async burnPosition(params: AlmmBurnPositionParams, tx = new Transaction()): Promise<Transaction> {
    validateRewardCount(params.rewards_token)
    tx.setSender(this.sdk.senderAddress)

    const { integrate, almm_pool } = this.sdk.sdkOptions
    const almmConfig = getPackagerConfigs(almm_pool)
    const hasRewards = params.rewards_token.length > 0
    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::${
        hasRewards ? `burn_position_reward${params.rewards_token.length}` : 'burn_position'
      }`,
      typeArguments: [params.coin_a, params.coin_b, ...params.rewards_token],
      arguments: [
        tx.object(almmConfig.factory),
        tx.object(params.pool_id),
        ...(hasRewards ? [tx.object(almmConfig.rewarder_global_vault)] : []),
        tx.object(params.position_id),
        tx.object(CLOCK_ADDRESS),
      ],
    })
    return tx
  }

  async shrinkPosition(params: AlmmShrinkPosition, tx = new Transaction()): Promise<Transaction> {
    validateRewardCount(params.rewards_token)
    tx.setSender(this.sdk.senderAddress)

    const { integrate, almm_pool } = this.sdk.sdkOptions
    const almmConfig = getPackagerConfigs(almm_pool)
    const hasRewards = params.rewards_token.length > 0
    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::${
        hasRewards ? `shrink_position_reward${params.rewards_token.length}` : 'shrink_position'
      }`,
      typeArguments: [params.coin_a, params.coin_b, ...params.rewards_token],
      arguments: [
        tx.object(almmConfig.factory),
        tx.object(params.pool_id),
        ...(hasRewards ? [tx.object(almmConfig.rewarder_global_vault)] : []),
        tx.object(params.position_id),
        tx.pure.u64(params.delta_percentage),
        tx.object(CLOCK_ADDRESS),
      ],
    })
    return tx
  }

  // // Create a position by percent
  // async mintPercent(params: MintPercentParams): Promise<Transaction> {
  //   const tx = new Transaction()
  //   tx.setSender(this.sdk.senderAddress)

  //   const { almm_pool, integrate } = this.sdk.sdkOptions
  //   const almmConfig = getPackagerConfigs(almm_pool)

  //   const typeArguments = [params.coinTypeA, params.coinTypeB]

  //   const allCoins = await this._sdk.getOwnerCoinAssets(this._sdk.senderAddress)
  //   const primaryCoinAInputs = TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(params.amountATotal), params.coinTypeA, false, true)
  //   const primaryCoinBInputs = TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(params.amountBTotal), params.coinTypeB, false, true)

  //   const args = [
  //     tx.object(params.pair),
  //     tx.object(almmConfig.factory),
  //     primaryCoinAInputs.targetCoin,
  //     primaryCoinBInputs.targetCoin,
  //     tx.pure.u64(params.amountATotal),
  //     tx.pure.u64(params.amountBTotal),
  //     tx.pure.vector('u32', params.storageIds),
  //     tx.pure.vector('u64', params.binsAPercent),
  //     tx.pure.vector('u64', params.binsBPercent),
  //     tx.pure.address(params.to),
  //     tx.object(CLOCK_ADDRESS),
  //   ]

  //   tx.moveCall({
  //     target: `${integrate.published_at}::${AlmmScript}::mint_percent`,
  //     typeArguments,
  //     arguments: args,
  //   })
  //   return tx
  // }

  // // Create a position by amount
  // async createPositionByAmount(params: MintAmountParams): Promise<Transaction> {
  //   const tx = new Transaction()
  //   tx.setSender(this.sdk.senderAddress)
  //   const { almm_pool, integrate } = this.sdk.sdkOptions
  //   const almmConfig = getPackagerConfigs(almm_pool)

  //   const typeArguments = [params.coinTypeA, params.coinTypeB]

  //   const allCoins = await this._sdk.getOwnerCoinAssets(this._sdk.senderAddress)
  //   const primaryCoinAInputs = TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(params.amountATotal), params.coinTypeA, false, true)
  //   const primaryCoinBInputs = TransactionUtil.buildCoinForAmount(tx, allCoins, BigInt(params.amountBTotal), params.coinTypeB, false, true)

  //   const args = [
  //     tx.object(params.pair),
  //     tx.object(almmConfig.factory),
  //     primaryCoinAInputs.targetCoin,
  //     primaryCoinBInputs.targetCoin,
  //     tx.pure.vector('u32', params.storageIds),
  //     tx.pure.vector('u64', params.amountsA),
  //     tx.pure.vector('u64', params.amountsB),
  //     tx.pure.address(params.to),
  //     tx.object(CLOCK_ADDRESS),
  //   ]

  //   tx.moveCall({
  //     target: `${integrate.published_at}::${AlmmScript}::mint_amounts`,
  //     typeArguments,
  //     arguments: args,
  //   })
  //   return tx
  // }

  async collectFeeAndRewardList(paramsList: AlmmCollectRewardParams[]): Promise<Transaction> {
    let tx = new Transaction()
    for (let index = 0; index < paramsList.length; index++) {
      const params = paramsList[index]
      tx = await this.collectFeeAndReward(params, tx)
    }
    return tx
  }

  async collectFeeAndReward(params: AlmmCollectRewardParams & AlmmCollectFeeParams, tx?: Transaction): Promise<Transaction> {
    validateRewardCount(params.rewards_token)
    if (!tx) {
      tx = new Transaction()
    }
    tx = await this.collectFees(params, tx)
    if (params.rewards_token.length > 0) {
      tx = await this.collectReward(params, tx)
    }
    return tx
  }

  async collectReward(params: AlmmCollectRewardParams, transaction?: Transaction): Promise<Transaction> {
    validateRewardCount(params.rewards_token)
    const tx = transaction || new Transaction()
    if (params.rewards_token.length === 0) {
      return tx
    }
    tx.setSender(this.sdk.senderAddress)

    const { integrate, almm_pool } = this.sdk.sdkOptions
    const almmConfig = getPackagerConfigs(almm_pool)
    const typeArguments = [params.coin_a, params.coin_b, ...params.rewards_token]
    const args = [
      tx.object(almmConfig.factory),
      tx.object(params.pool_id),
      tx.object(almmConfig.rewarder_global_vault),
      tx.object(params.position_id),
      tx.object(CLOCK_ADDRESS),
    ]
    let target = `${integrate.published_at}::${AlmmScript}::collect_reward`
    if (params.rewards_token.length > 1) {
      target = `${integrate.published_at}::${AlmmScript}::collect_reward${params.rewards_token.length}`
    }

    tx.moveCall({
      target,
      typeArguments,
      arguments: args,
    })
    return tx
  }

  async collectFees(params: AlmmCollectFeeParams, transaction?: Transaction): Promise<Transaction> {
    const tx = transaction || new Transaction()
    tx.setSender(this.sdk.senderAddress)

    const { integrate, almm_pool } = this.sdk.sdkOptions
    const almmConfig = getPackagerConfigs(almm_pool)

    const typeArguments = [params.coin_a, params.coin_b]
    const args = [tx.object(almmConfig.factory), tx.object(params.pool_id), tx.object(params.position_id), tx.object(CLOCK_ADDRESS)]

    const target = `${integrate.published_at}::${AlmmScript}::collect_fees`

    tx.moveCall({
      target,
      typeArguments,
      arguments: args,
    })
    return tx
  }

  async createPairAddLiquidity(params: AlmmCreatePairAddLiquidityParams): Promise<Transaction> {
    const tx = new Transaction()
    tx.setSender(this.sdk.senderAddress)

    const { clmm_pool, almm_pool, integrate } = this.sdk.sdkOptions
    const { global_config_id } = getPackagerConfigs(clmm_pool)
    const almmConfig = getPackagerConfigs(almm_pool)
    const typeArguments = [params.coinTypeA, params.coinTypeB]

    const allCoins = await this._sdk.getOwnerCoinAssetsForTypes(this._sdk.senderAddress, [params.coinTypeA, params.coinTypeB])

    const amountsX = normalizeU64Amounts(params.amountsX, 'amountsX')
    const amountsY = normalizeU64Amounts(params.amountsY, 'amountsY')
    const amountATotal = amountsX.reduce((total, amount) => total + BigInt(amount), BigInt(0))
    const amountBTotal = amountsY.reduce((total, amount) => total + BigInt(amount), BigInt(0))
    normalizeU64Amount(amountATotal, 'amountsX total')
    normalizeU64Amount(amountBTotal, 'amountsY total')

    const primaryCoinAInputs = TransactionUtil.buildCoinForAmount(tx, allCoins, amountATotal, params.coinTypeA, false, true)
    const primaryCoinBInputs = TransactionUtil.buildCoinForAmount(tx, allCoins, amountBTotal, params.coinTypeB, false, true)

    const storageIds: number[] = []
    params.realIds.forEach((i) => {
      storageIds.push(get_storage_id_from_real_id(i))
    })
    const args = [
      tx.object(almmConfig.factory),
      tx.object(global_config_id),
      tx.pure.u64(params.baseFee),
      tx.pure.u16(params.binStep),
      tx.pure.u32(get_storage_id_from_real_id(params.activeId)),
      primaryCoinAInputs.targetCoin,
      primaryCoinBInputs.targetCoin,
      tx.pure.vector('u32', storageIds),
      tx.pure.vector('u64', amountsX),
      tx.pure.vector('u64', amountsY),
      tx.pure.address(params.to),
      tx.object(CLOCK_ADDRESS),
    ]
    const target = `${integrate.published_at}::${AlmmScript}::create_pair_add_liquidity`

    tx.moveCall({
      target,
      typeArguments,
      arguments: args,
    })
    return tx
  }

  async swap(params: ALMMSwapParams): Promise<Transaction> {
    const tx = new Transaction()
    tx.setSender(this.sdk.senderAddress)
    const amountIn = normalizeU64Amount(params.amountIn, 'amountIn')
    const minAmountOut = normalizeU64Amount(params.minAmountOut, 'minAmountOut')

    const { clmm_pool, almm_pool, integrate } = this.sdk.sdkOptions
    const { global_config_id } = getPackagerConfigs(clmm_pool)
    const almmConfig = getPackagerConfigs(almm_pool)
    const typeArguments = [params.coinTypeA, params.coinTypeB]

    const allCoinAsset = await this._sdk.getOwnerCoinAssetsForTypes(this._sdk.senderAddress, [
      params.swapForY ? params.coinTypeA : params.coinTypeB,
    ])
    const primaryCoinInputA = TransactionUtil.buildCoinForAmount(
      tx,
      allCoinAsset,
      params.swapForY ? BigInt(amountIn) : BigInt(0),
      params.coinTypeA,
      false,
      true
    )

    const primaryCoinInputB = TransactionUtil.buildCoinForAmount(
      tx,
      allCoinAsset,
      params.swapForY ? BigInt(0) : BigInt(amountIn),
      params.coinTypeB,
      false,
      true
    )

    const args = [
      tx.object(almmConfig.factory),
      tx.object(params.pair),
      tx.object(global_config_id),
      primaryCoinInputA.targetCoin,
      primaryCoinInputB.targetCoin,
      tx.pure.u64(amountIn),
      tx.pure.u64(minAmountOut),
      tx.pure.bool(params.swapForY),
      tx.pure.address(params.to),
      tx.object(CLOCK_ADDRESS),
    ]

    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::swap`,
      typeArguments,
      arguments: args,
    })
    return tx
  }

  async fetchBins(params: FetchBinsParams): Promise<EventBin[]> {
    const tx = new Transaction()
    const { integrate, simulationAccount } = this.sdk.sdkOptions

    const typeArguments = [params.coinTypeA, params.coinTypeB]
    const args = [tx.object(params.pair), tx.pure.u64(params.offset), tx.pure.u64(params.limit)]

    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::fetch_bins`,
      arguments: args,
      typeArguments,
    })

    const simulateRes = await this.sdk.fullClient.devInspectTransactionBlock({
      transactionBlock: tx,
      sender: simulationAccount.address,
    })

    if (simulateRes.error != null) {
      throw new Error(`swap code: ${formatSimulationError(simulateRes.error)}`)
    }

    const [fetchBinsEvent] = requireSimulationEvents(simulateRes, 'EventFetchBins', 'fetchBins')
    const { bins } = fetchBinsEvent.parsedBcs
    const res: EventBin[] = bins
    res.forEach((bin) => {
      bin.real_bin_id = get_real_id(Number(bin.storage_id))
    })
    return res.sort((a, b) => a.real_bin_id - b.real_bin_id)
  }

  // /**
  //  * Gets a list of positions for the given account address.
  //  * @param accountAddress The account address to get positions for.
  //  * @param assignPoolIds An array of pool IDs to filter the positions by.
  //  * @returns array of Position objects.
  //  */
  // async getUserPositionById(positionId: string, showDisplay = true): Promise<AlmmPositionInfo> {
  //   let position
  //   const ownerRes: any = await this._sdk.fullClient.getObject({
  //     id: positionId,
  //     options: { showContent: true, showType: true, showDisplay, showOwner: true },
  //   })

  //   const type = extractStructTagFromType(ownerRes.data.type)
  //   if (type.full_address === this.buildPositionType()) {
  //     position = this.buildPosition(ownerRes)
  //   } else {
  //     throw new ClmmpoolsError(`Almm Position not exists. Get Position error:${ownerRes.error}`, PositionErrorCode.InvalidPositionObject)
  //   }
  //   const poolMap = new Set<string>()
  //   poolMap.add(position.pool)
  //   const pool = (await this.getPoolInfo(Array.from(poolMap)))[0]
  //   const _params: GetPairRewarderParams[] = []
  //   _params.push({
  //     pool_id: pool.pool_id,
  //     coin_a: pool.coin_a,
  //     coin_b: pool.coin_b,
  //   })

  //   const pool_reward_coins = await this.getPairRewarders(_params)
  //   // 1. Get Liquidity
  //   // 2. Get rewards
  //   // 3. Get fees
  //   const positionLiquidity = await this.getPositionLiquidity({
  //     pair: position.pool,
  //     positionId: position.pos_object_id,
  //     coinTypeA: pool!.coin_a,
  //     coinTypeB: pool!.coin_b,
  //   })
  //   const rewards_token = pool_reward_coins.get(position.pool) || []
  //   let positionRewards: AlmmEventEarnedRewards = { position_id: position.pos_object_id, reward: [], amount: [] }
  //   if (rewards_token.length > 0) {
  //     positionRewards = await this.getEarnedRewards({
  //       pool_id: position.pool,
  //       position_id: position.pos_object_id,
  //       coin_a: pool!.coin_a,
  //       coin_b: pool!.coin_b,
  //       rewards_token: pool_reward_coins.get(position.pool) || [],
  //     })
  //   }

  //   const positionFees = await this.getEarnedFees({
  //     pool_id: position.pool,
  //     position_id: position.pos_object_id,
  //     coin_a: pool!.coin_a,
  //     coin_b: pool!.coin_b,
  //   })

  //   return {
  //     position,
  //     liquidity: positionLiquidity,
  //     rewards: positionRewards,
  //     fees: positionFees,
  //     contractPool: pool,
  //   }
  // }

  /**
   * Gets a list of positions for the given account address.
   * @param positionId The account address to get positions for.
   * @param assignPoolIds An array of pool IDs to filter the positions by.
   * @returns array of Position objects.
   */
  async getUserPositionById(positionId: string, showDisplay = true): Promise<AlmmPositionInfo[]> {
    const allPosition = []
    const ownerRes = await this._sdk.fullClient.getObject({
      id: positionId,
      options: { showContent: true, showType: true, showDisplay, showOwner: true },
    })
    if (ownerRes.data) {
      const type = extractStructTagFromType(ownerRes.data.type!)
      if (type.full_address === this.buildPositionType()) {
        const position = this.buildPosition(ownerRes)
        const cacheKey = `${position.pos_object_id}_getPositionList`
        this.updateCache(cacheKey, position, cacheTime24h)
        allPosition.push(position)
      }
      return await this.getUserPositionInfo(allPosition)
    }
    return []
  }

  /**
   * Gets a list of positions for the given account address.
   * @param accountAddress The account address to get positions for.
   * @param assignPoolIds An array of pool IDs to filter the positions by.
   * @param showDisplay When some testnet rpc nodes can't return object's display data, you can set this option to false, avoid returning errors. Default set true.
   * @returns array of Position objects.
   */
  async getUserPositions(accountAddress: string, assignPoolIds: string[] = [], showDisplay = true): Promise<AlmmPositionInfo[]> {
    const allPosition = []
    const ownerRes: any = await this._sdk.fullClient.getOwnedObjectsByPage(accountAddress, {
      options: { showType: true, showContent: true, showDisplay, showOwner: true },
      filter: { StructType: this.buildPositionType() },
    })

    const hasAssignPoolIds = assignPoolIds.length > 0
    for (const item of ownerRes.data as any[]) {
      const type = extractStructTagFromType(item.data.type)

      if (type.full_address === this.buildPositionType()) {
        const position = this.buildPosition(item)
        const cacheKey = `${position.pos_object_id}_getPositionList`
        this.updateCache(cacheKey, position, cacheTime24h)
        if (hasAssignPoolIds) {
          if (assignPoolIds.includes(position.pool)) {
            allPosition.push(position)
          }
        } else {
          allPosition.push(position)
        }
      }
    }
    return this.getUserPositionInfo(allPosition)
  }

  private async getUserPositionInfo(allPosition: AlmmPosition[]): Promise<AlmmPositionInfo[]> {
    const poolMap = new Set<string>()
    for (const item of allPosition) {
      poolMap.add(item.pool)
    }
    const poolList = await this.getPoolInfo(Array.from(poolMap), false)
    const _params: GetPairRewarderParams[] = []

    for (const pool of poolList) {
      _params.push({
        pool_id: pool.pool_id,
        coin_a: pool.coin_a,
        coin_b: pool.coin_b,
      })
    }

    const pool_reward_coins = await this.getPairRewarders(_params)

    const positionsLiquidityRes: EventPositionLiquidity[] = []
    const positionsRewardsRes: AlmmEventEarnedRewards[] = []
    const positionsFeesRes: AlmmEventEarnedFees[] = []

    // 1. Get Liquidity
    // 2. Get rewards
    // 3. Get fees
    for (const item of allPosition) {
      const pool = poolList.find((pool) => pool.pool_id === item.pool)
      const tx = new Transaction()
      this._getPositionLiquidity(
        {
          pair: item.pool,
          positionId: item.pos_object_id,
          coinTypeA: pool!.coin_a,
          coinTypeB: pool!.coin_b,
        },
        tx
      )
      if (pool_reward_coins.has(item.pool) && pool_reward_coins.get(item.pool)?.length !== 0) {
        await this._getEarnedRewards(
          {
            pool_id: item.pool,
            position_id: item.pos_object_id,
            coin_a: pool!.coin_a,
            coin_b: pool!.coin_b,
            rewards_token: pool_reward_coins.get(item.pool) || [],
          },
          tx
        )
      }
      this._getEarnedFees(
        {
          pool_id: item.pool,
          position_id: item.pos_object_id,
          coin_a: pool!.coin_a,
          coin_b: pool!.coin_b,
        },
        tx
      )

      const { simulationAccount } = this.sdk.sdkOptions
      const simulateRes = await this.sdk.fullClient.devInspectTransactionBlock({
        transactionBlock: tx,
        sender: simulationAccount.address,
      })

      if (simulateRes.error != null) {
        throw new Error(`fetchPositionLiquidity error code: ${formatSimulationError(simulateRes.error)}`)
      }

      const positionLiquidityEvents = simulationEventsByName(simulateRes, 'EventPositionLiquidity')
      if (positionLiquidityEvents.length === 0) {
        throw new Error('getUserPositionInfo simulation did not emit EventPositionLiquidity')
      }
      positionLiquidityEvents.forEach((item: any) => {
        positionsLiquidityRes.push({
          position_id: item.parsedBcs.position_id,
          shares: item.parsedBcs.shares,
          liquidity: item.parsedBcs.liquidity,
          x_equivalent: item.parsedBcs.x_equivalent,
          y_equivalent: item.parsedBcs.y_equivalent,
          bin_real_ids: (item.parsedBcs.bin_ids as number[]).map((id) => get_real_id(id)),
          bin_x_eq: item.parsedBcs.bin_x_eq,
          bin_y_eq: item.parsedBcs.bin_y_eq,
          bin_liquidity: item.parsedBcs.bin_liquidity,
        })
      })

      const earnedFeesEvents = simulationEventsByName(simulateRes, 'EventEarnedFees')
      if (earnedFeesEvents.length === 0) {
        throw new Error('getUserPositionInfo simulation did not emit EventEarnedFees')
      }
      earnedFeesEvents.forEach((item: any) => {
        positionsFeesRes.push({
          position_id: item.parsedBcs.position_id,
          x: item.parsedBcs.x.name,
          y: item.parsedBcs.y.name,
          fee_x: item.parsedBcs.fee_x,
          fee_y: item.parsedBcs.fee_y,
        })
      })

      const expectedRewards = pool_reward_coins.has(item.pool) && pool_reward_coins.get(item.pool)?.length !== 0
      if (expectedRewards) {
        const earnedRewardsEvents = [
          ...simulationEventsByName(simulateRes, 'EventEarnedRewards'),
          ...simulationEventsByName(simulateRes, 'EventEarnedRewards2'),
          ...simulationEventsByName(simulateRes, 'EventEarnedRewards3'),
        ]
        if (earnedRewardsEvents.length === 0) {
          throw new Error('getUserPositionInfo simulation did not emit EventEarnedRewards')
        }
        earnedRewardsEvents.forEach((item: any) => {
          if (extractStructTagFromType(item.type).name === `EventEarnedRewards`) {
            positionsRewardsRes.push({
              position_id: item.parsedBcs.position_id,
              reward: [item.parsedBcs.reward.name],
              amount: [item.parsedBcs.amount],
            })
          }
          if (extractStructTagFromType(item.type).name === `EventEarnedRewards2`) {
            positionsRewardsRes.push({
              position_id: item.parsedBcs.position_id,
              reward: [item.parsedBcs.reward1.name, item.parsedBcs.reward2.name],
              amount: [item.parsedBcs.amount1, item.parsedBcs.amount2],
            })
          }
          if (extractStructTagFromType(item.type).name === `EventEarnedRewards3`) {
            positionsRewardsRes.push({
              position_id: item.parsedBcs.position_id,
              reward: [item.parsedBcs.reward1.name, item.parsedBcs.reward2.name, item.parsedBcs.reward3.name],
              amount: [item.parsedBcs.amount1, item.parsedBcs.amount2, item.parsedBcs.amount3],
            })
          }
        })
      }
    }

    const out = []
    for (let i = 0; i < allPosition.length; i++) {
      const item = allPosition[i]
      const pool = poolList.find((pool) => pool.pool_id === item.pool)
      const positionLiquidity = positionsLiquidityRes.find((liquidity) => liquidity.position_id === item.pos_object_id)
      const positionRewards = positionsRewardsRes.find((rewards) => rewards.position_id === item.pos_object_id)
      const positionFees = positionsFeesRes.find((fees) => fees.position_id === item.pos_object_id)
      out.push({
        position: allPosition[i],
        liquidity: positionLiquidity!,
        rewards: positionRewards || { position_id: item.pos_object_id, reward: [], amount: [] },
        fees: positionFees!,
        contractPool: pool!,
        coin_type_a: pool?.coin_a || '',
        coin_type_b: pool?.coin_b || '',
      })
    }

    return out
  }

  private buildPosition(object: SuiObjectResponse): AlmmPosition {
    if (object.error != null || object.data?.content?.dataType !== 'moveObject') {
      throw new ClmmpoolsError(`Almm Position not exists. Get Position error:${object.error}`, PositionErrorCode.InvalidPositionObject)
    }
    const fields = getObjectFields(object)

    const ownerWarp = getObjectOwner(object) as {
      AddressOwner: string
    }

    // adapter new/old bin format
    let bin_real_ids: number[] = []
    if (fields.bin_count !== undefined && fields.bin_count !== null) {
      const binCount = Number(fields.bin_count)
      const binStart = Number(fields.bin_start)
      bin_real_ids = new Array(binCount).fill(1).map((_, index) => get_real_id(binStart + index))
    } else if (Array.isArray(fields.bin_ids)) {
      bin_real_ids = (fields.bin_ids as number[]).map((id) => get_real_id(Number(id)))
    }
    return {
      pos_object_id: getMoveIdValue(fields.id) || object.data.objectId,
      owner: ownerWarp.AddressOwner,
      pool: fields.pair_id,
      bin_real_ids,
      type: '',
    }
  }

  // return [coin_a, coin_b]
  private async getPoolCoins(pools: string[]): Promise<Map<string, string[]>> {
    const res = await this._sdk.fullClient.multiGetObjects({ ids: pools, options: { showContent: true } })

    const poolCoins = new Map<string, string[]>()

    res.forEach((item) => {
      if (item.error != null || item.data?.content?.dataType !== 'moveObject') {
        throw new Error(`Failed to get poolCoins with err: ${item.error}`)
      }

      const type = getObjectType(item) as string
      const poolTypeFields = extractStructTagFromType(type)

      poolCoins.set(item.data.objectId, poolTypeFields.type_arguments)
    })
    return poolCoins
  }

  private buildPositionType(): string {
    return `${this._sdk.sdkOptions.almm_pool.package_id}::almm_position::Position`
  }

  async getPositionsLiquidityLimit(params: GetPositionLiquidityParams[]): Promise<EventPositionLiquidity[]> {
    const out: EventPositionLiquidity[] = []
    const limit = 2

    for (let i = 0; i < params.length; i += limit) {
      if (i + limit >= params.length) {
        const res = await this.getPositionsLiquidity(params.slice(i, params.length))
        out.push(...res)
        return out
      }
      const res = await this.getPositionsLiquidity(params.slice(i, i + limit))
      out.push(...res)
    }
    return out
  }

  private async getPositionsLiquidity(params: GetPositionLiquidityParams[]): Promise<EventPositionLiquidity[]> {
    let tx = new Transaction()
    for (const param of params) {
      tx = await this._getPositionLiquidity(param, tx)
    }
    return this._parsePositionLiquidity(tx)
  }

  private async _getPositionLiquidity(params: GetPositionLiquidityParams, tx?: Transaction): Promise<Transaction> {
    tx = tx || new Transaction()
    const { integrate } = this.sdk.sdkOptions

    const typeArguments = [params.coinTypeA, params.coinTypeB]
    const args = [tx.object(params.pair), tx.object(params.positionId)]

    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::position_liquidity`,
      arguments: args,
      typeArguments,
    })
    return tx
  }

  private async _parsePositionLiquidity(tx: Transaction): Promise<EventPositionLiquidity[]> {
    const { simulationAccount } = this.sdk.sdkOptions
    const simulateRes = await this.sdk.fullClient.devInspectTransactionBlock({
      transactionBlock: tx,
      sender: simulationAccount.address,
    })

    if (simulateRes.error != null) {
      throw new Error(`fetchPositionLiquidity error code: ${formatSimulationError(simulateRes.error)}`)
    }

    const out: EventPositionLiquidity[] = []
    requireSimulationEvents(simulateRes, 'EventPositionLiquidity', 'fetchPositionLiquidity').forEach((item: any) => {
      out.push({
        position_id: item.parsedBcs.position_id,
        shares: item.parsedBcs.shares,
        liquidity: item.parsedBcs.liquidity,
        x_equivalent: item.parsedBcs.x_equivalent,
        y_equivalent: item.parsedBcs.y_equivalent,
        bin_real_ids: (item.parsedBcs.bin_ids as number[]).map((id) => get_real_id(id)),
        bin_x_eq: item.parsedBcs.bin_x_eq,
        bin_y_eq: item.parsedBcs.bin_y_eq,
        bin_liquidity: item.parsedBcs.bin_liquidity,
      })
    })
    return out
  }

  async getPairLiquidity(params: GetPairLiquidityParams): Promise<EventPairLiquidity> {
    const tx = new Transaction()
    const { integrate, simulationAccount } = this.sdk.sdkOptions

    const typeArguments = [params.coinTypeA, params.coinTypeB]
    const args = [tx.object(params.pair)]

    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::pair_liquidity`,
      arguments: args,
      typeArguments,
    })

    const simulateRes = await this.sdk.fullClient.devInspectTransactionBlock({
      transactionBlock: tx,
      sender: simulationAccount.address,
    })

    if (simulateRes.error != null) {
      throw new Error(`getPairLiquidity error code: ${formatSimulationError(simulateRes.error)}`)
    }

    const [pairLiquidityEvent] = requireSimulationEvents(simulateRes, 'EventPairLiquidity', 'getPairLiquidity')
    const out: EventPairLiquidity = {
      shares: pairLiquidityEvent.parsedBcs.shares,
      liquidity: pairLiquidityEvent.parsedBcs.liquidity,
      x: pairLiquidityEvent.parsedBcs.x,
      y: pairLiquidityEvent.parsedBcs.y,
      bin_ids: pairLiquidityEvent.parsedBcs.bin_ids,
      bin_x: pairLiquidityEvent.parsedBcs.bin_x,
      bin_y: pairLiquidityEvent.parsedBcs.bin_y,
    }
    return out
  }

  async getEarnedFeesLimit(params: AlmmCollectFeeParams[]): Promise<AlmmEventEarnedFees[]> {
    const out: AlmmEventEarnedFees[] = []
    const limit = 2

    for (let i = 0; i < params.length; i += limit) {
      if (i + limit >= params.length) {
        const res = await this.getEarnedFees(params.slice(i, params.length))
        out.push(...res)
        return out
      }
      const res = await this.getEarnedFees(params.slice(i, i + limit))
      out.push(...res)
    }
    return out
  }

  private async getEarnedFees(params: AlmmCollectFeeParams[]): Promise<AlmmEventEarnedFees[]> {
    if (params.length === 0) {
      return []
    }

    let tx = new Transaction()
    for (const param of params) {
      tx = await this._getEarnedFees(param, tx)
    }
    return this._parseEarnedFees(tx)
  }

  private async _getEarnedFees(params: AlmmCollectFeeParams, tx?: Transaction): Promise<Transaction> {
    tx = tx || new Transaction()
    const { integrate } = this.sdk.sdkOptions

    const typeArguments = [params.coin_a, params.coin_b]
    const args = [tx.object(params.pool_id), tx.object(params.position_id)]

    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::earned_fees`,
      arguments: args,
      typeArguments,
    })
    return tx
  }

  private async _parseEarnedFees(tx: Transaction): Promise<AlmmEventEarnedFees[]> {
    const { simulationAccount } = this.sdk.sdkOptions
    const simulateRes = await this.sdk.fullClient.devInspectTransactionBlock({
      transactionBlock: tx,
      sender: simulationAccount.address,
    })

    const out: AlmmEventEarnedFees[] = []
    if (simulateRes.error != null) {
      throw new Error(`fetchPairRewards error code: ${formatSimulationError(simulateRes.error)}`)
    }
    requireSimulationEvents(simulateRes, 'EventEarnedFees', 'fetchPairRewards').forEach((item: any) => {
      out.push({
        position_id: item.parsedBcs.position_id,
        x: item.parsedBcs.x.name,
        y: item.parsedBcs.y.name,
        fee_x: item.parsedBcs.fee_x,
        fee_y: item.parsedBcs.fee_y,
      })
    })
    return out
  }

  async getEarnedRewards(params: AlmmRewardsParams[]): Promise<AlmmEventEarnedRewards[]> {
    params.forEach((param) => validateRewardCount(param.rewards_token))
    let tx = new Transaction()
    let hasRewardRequest = false
    for (const param of params) {
      if (param.rewards_token.length !== 0) {
        hasRewardRequest = true
        tx = await this._getEarnedRewards(param, tx)
      }
    }
    if (!hasRewardRequest) {
      return []
    }
    return this._parseEarnedRewards(tx)
  }

  private async _getEarnedRewards(params: AlmmRewardsParams, tx?: Transaction): Promise<Transaction> {
    validateRewardCount(params.rewards_token)
    tx = tx || new Transaction()
    const { integrate } = this.sdk.sdkOptions

    const typeArguments = [params.coin_a, params.coin_b, ...params.rewards_token]

    const args = [tx.object(params.pool_id), tx.object(params.position_id), tx.object(CLOCK_ADDRESS)]
    let target = `${integrate.published_at}::${AlmmScript}::earned_rewards`
    if (params.rewards_token.length === 3) {
      target = `${integrate.published_at}::${AlmmScript}::earned_reward3`
    } else if (params.rewards_token.length > 1) {
      target = `${integrate.published_at}::${AlmmScript}::earned_rewards${params.rewards_token.length}`
    }

    tx.moveCall({
      target,
      arguments: args,
      typeArguments,
    })

    return tx
  }

  private async _parseEarnedRewards(tx: Transaction): Promise<AlmmEventEarnedRewards[]> {
    const { simulationAccount } = this.sdk.sdkOptions
    const simulateRes = await this.sdk.fullClient.devInspectTransactionBlock({
      transactionBlock: tx,
      sender: simulationAccount.address,
    })

    const res: AlmmEventEarnedRewards[] = []
    if (simulateRes.error != null) {
      throw new Error(`getEarnedRewards error code: ${formatSimulationError(simulateRes.error)}`)
    }
    const earnedRewardEvents = [
      ...simulationEventsByName(simulateRes, 'EventEarnedRewards'),
      ...simulationEventsByName(simulateRes, 'EventEarnedRewards2'),
      ...simulationEventsByName(simulateRes, 'EventEarnedRewards3'),
    ]
    if (earnedRewardEvents.length === 0) {
      throw new Error('getEarnedRewards simulation did not emit EventEarnedRewards')
    }
    earnedRewardEvents.forEach((item: any) => {
      if (extractStructTagFromType(item.type).name === `EventEarnedRewards`) {
        res.push({
          position_id: item.parsedBcs.position_id,
          reward: [item.parsedBcs.reward.name],
          amount: [item.parsedBcs.amount],
        })
      } else if (extractStructTagFromType(item.type).name === `EventEarnedRewards2`) {
        res.push({
          position_id: item.parsedBcs.position_id,
          reward: [item.parsedBcs.reward1.name, item.parsedBcs.reward2.name],
          amount: [item.parsedBcs.amount1, item.parsedBcs.amount2],
        })
      } else if (extractStructTagFromType(item.type).name === `EventEarnedRewards3`) {
        res.push({
          position_id: item.parsedBcs.position_id,
          reward: [item.parsedBcs.reward1.name, item.parsedBcs.reward2.name, item.parsedBcs.reward3.name],
          amount: [item.parsedBcs.amount1, item.parsedBcs.amount2, item.parsedBcs.amount3],
        })
      }
    })
    return res
  }

  // return pool_id => reward_tokens
  async getPairRewarders(params: GetPairRewarderParams[]): Promise<Map<string, string[]>> {
    if (params.length === 0) {
      return new Map<string, string[]>()
    }

    let tx = new Transaction()
    for (const param of params) {
      tx = await this._getPairRewarders(param, tx)
    }
    return this._parsePairRewarders(tx)
  }

  private async _getPairRewarders(params: GetPairRewarderParams, tx?: Transaction): Promise<Transaction> {
    tx = tx || new Transaction()
    const { integrate } = this.sdk.sdkOptions

    const typeArguments = [params.coin_a, params.coin_b]
    const args = [tx.object(params.pool_id)]

    tx.moveCall({
      target: `${integrate.published_at}::${AlmmScript}::get_pair_rewarders`,
      arguments: args,
      typeArguments,
    })
    return tx
  }

  private async _parsePairRewarders(tx: Transaction): Promise<Map<string, string[]>> {
    const { simulationAccount } = this.sdk.sdkOptions

    const simulateRes = await this.sdk.fullClient.devInspectTransactionBlock({
      transactionBlock: tx,
      sender: simulationAccount.address,
    })

    const out = new Map<string, string[]>()
    if (simulateRes.error != null) {
      throw new Error(`getPairReward error code: ${formatSimulationError(simulateRes.error)}`)
    }
    requireSimulationEvents(simulateRes, 'EventPairRewardTypes', 'getPairReward').forEach((item: any) => {
      const pairRewards: AlmmEventPairRewardTypes = {
        pair_id: '',
        tokens: [],
      }

      pairRewards.pair_id = item.parsedBcs.pair_id
      item.parsedBcs.tokens.forEach((token: any) => {
        pairRewards.tokens.push(token.name)
      })

      out.set(pairRewards.pair_id, pairRewards.tokens)
    })
    return out
  }

  /**
   * Updates the cache for the given key.
   *
   * @param key The key of the cache entry to update.
   * @param data The data to store in the cache.
   * @param time The time in minutes after which the cache entry should expire.
   */
  updateCache(key: string, data: SuiResource, time = cacheTime5min) {
    let cacheData = this._cache[key]
    if (cacheData) {
      cacheData.overdueTime = getFutureTime(time)
      cacheData.value = data
    } else {
      cacheData = new CachedContent(data, getFutureTime(time))
    }
    this._cache[key] = cacheData
  }

  /**
   * Gets the cache entry for the given key.
   *
   * @param key The key of the cache entry to get.
   * @param forceRefresh Whether to force a refresh of the cache entry.
   * @returns The cache entry for the given key, or undefined if the cache entry does not exist or is expired.
   */
  getCache<T>(key: string, forceRefresh = false): T | undefined {
    const cacheData = this._cache[key]
    const isValid = cacheData?.isValid()
    if (!forceRefresh && isValid) {
      return cacheData.value as T
    }
    if (!isValid) {
      delete this._cache[key]
    }
    return undefined
  }
}
