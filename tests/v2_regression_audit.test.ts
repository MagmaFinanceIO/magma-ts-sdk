import { jest } from '@jest/globals'
import BN from 'bn.js'
import BaseDecimal from 'decimal.js'
import { bcs } from '@mysten/sui/bcs'
import { Transaction } from '@mysten/sui/transactions'
import { toBase64 } from '@mysten/sui/utils'
import { initMainnetSDK, clmmMainnet } from '../src/config/mainnet'
import { initTestnetSDK, clmmTestnet } from '../src/config/testnet'
import { estPoolAPR, estPositionAPRWithDeltaMethod, estPositionAPRWithMultiMethod } from '../src/math/apr'
import { get_price_x128_from_real_id, get_real_id, get_real_id_from_price_x128, get_storage_id_from_real_id } from '../src/math/almmPrice'
import { StrategyType, toAmountsBothSideByStrategy } from '../src/math/almmStrategy'
import { autoFillXByWeight, autoFillYByWeight, toAmountBothSide } from '../src/math/almmWeightToAmounts'
import { ClmmPoolUtil, computeSwapStep } from '../src/math/clmm'
import { SplitSwap, SplitUnit } from '../src/math/SplitSwap'
import { Percentage } from '../src/math/percentage'
import { MathUtil } from '../src/math/utils'
import { TickMath } from '../src/math/tick'
import { BinMath } from '../src/math/bin'
import { Graph, GraphEdge, GraphVertex } from '../src/utils/graph'
import { serializeDynamicFieldName } from '../src/modules/rpc/dynamicFieldAdapter'
import { toLegacyObjectResponse } from '../src/modules/rpc/objectAdapter'
import { validateEndpoint } from '../src/modules/rpc/validation'
import { RpcModule } from '../src/modules/rpcModule'
import { buildTickData } from '../src/utils/common'
import { TxBlock } from '../src/utils/tx-block'
import { bufferToHex, toBuffer } from '../src/utils/hex'
import { d, fromDecimalsAmount, toDecimalsAmount } from '../src/utils/numbers'
import { TransactionUtil } from '../src/utils/transaction-util'

const VALID_ADDR = '0x00000000000000000000000000000000000000000000000000000000000000aa'
const POOL_ID = '0x0000000000000000000000000000000000000000000000000000000000000101'
const POS_ID = '0x0000000000000000000000000000000000000000000000000000000000000202'
const SUI = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'

describe('magma-ts-sdk v2.0.2 regression audit', () => {
  test('buildTickData parses both Sui v2 flat gRPC JSON and legacy nested .fields', () => {
    const flatResp: any = {
      data: {
        objectId: POOL_ID,
        content: {
          dataType: 'moveObject',
          type: '0x2::dynamic_field::Field<u64, 0x1::skip_list::Node<0x1::tick::Tick>>',
          fields: {
            value: {
              value: {
                index: { bits: 4294967196 }, // -100 as u32
                sqrt_price: '18446744073709551616',
                liquidity_net: { bits: '1000' },
                liquidity_gross: '2000',
                fee_growth_outside_a: '10',
                fee_growth_outside_b: '20',
                rewards_growth_outside: ['1', '2', '3'],
              },
            },
          },
        },
      },
    }
    const tick = buildTickData(flatResp)
    expect(tick.index).toBe(-100)
    expect(tick.liquidityNet.toString()).toBe('1000')
    expect(tick.liquidityGross.toString()).toBe('2000')
  })

  test('ALMM getPoolInfo parses Sui v2 flat gRPC JSON without .fields wrappers', async () => {
    const sdk = initMainnetSDK()
    jest.spyOn(sdk.fullClient, 'batchGetObjects').mockResolvedValue([
      {
        data: {
          objectId: POOL_ID,
          content: {
            dataType: 'moveObject',
            type: '0x532b::almm_pair::AlmmPair<0x2::sui::SUI, 0xdba3::usdc::USDC>',
            fields: {
              id: POOL_ID,
              bin_step: 20,
              x: { name: SUI },
              y: { name: USDC },
              reserve_x: '1000',
              reserve_y: '2000',
              liquidity: '3000',
              params: {
                base_factor: 10000,
                active_index: 8388608,
              },
              rewarder_manager: {
                rewarders: [
                  {
                    emissions_per_second: '18446744073709551616',
                    reward_coin: { name: SUI },
                    growth_global: '99',
                  },
                ],
              },
            },
          },
        },
      } as any,
    ])

    const [pool] = await sdk.Almm.getPoolInfo([POOL_ID], false)
    expect(pool.pool_id).toBe(POOL_ID)
    expect(pool.coin_a).toBe(SUI)
    expect(pool.coin_b).toBe(USDC)
    expect(pool.active_index).toBe(8388608)
    expect(pool.rewarder_infos).toHaveLength(1)
  })

  test('ALMM burnPosition, shrinkPosition, collectReward pass ALMM rewarder_global_vault and preserve tx chain', async () => {
    const sdk = initMainnetSDK()
    sdk.senderAddress = VALID_ADDR
    const almmVault = sdk.sdkOptions.almm_pool.config!.rewarder_global_vault

    const burnTx = await sdk.Almm.burnPosition({
      pool_id: POOL_ID,
      position_id: POS_ID,
      coin_a: SUI,
      coin_b: USDC,
      rewards_token: [SUI],
    })
    const burnInputs = (burnTx.getData() as any).inputs.map((i: any) => i.UnresolvedObject?.objectId).filter(Boolean)
    expect(burnInputs).toContain(almmVault)
    expect(burnInputs).not.toContain(sdk.sdkOptions.clmm_pool.config!.global_vault_id)

    const batchTx = await sdk.Almm.collectFeeAndRewardList([
      { pool_id: POOL_ID, position_id: POS_ID, coin_a: SUI, coin_b: USDC, rewards_token: [SUI] },
      { pool_id: POOL_ID, position_id: POOL_ID, coin_a: SUI, coin_b: USDC, rewards_token: [] },
    ])
    const moveCalls = batchTx.getData().commands.filter((c: any) => c.$kind === 'MoveCall')
    // Position 1: collect_fees + collect_reward; Position 2: collect_fees
    expect(moveCalls).toHaveLength(3)
  })

  test('TxBlock accepts valid Sui addresses and rejects invalid ones', () => {
    const block = new TxBlock()
    expect(() => block.transferSui(VALID_ADDR, 100)).not.toThrow()
    expect(() => block.transferSui('0x123', 100)).toThrow('Invalid recipient address')
    expect(() => block.transferCoin('invalid', 100, [POS_ID])).toThrow('Invalid recipient address')
  })

  test('TransactionUtil.buildTransferLockTransaction passes recipient as pure address, not object', () => {
    const sdk = initMainnetSDK()
    sdk.senderAddress = VALID_ADDR
    sdk.sdkOptions.ve33.config = {
      voting_escrow_id: POOL_ID,
      magma_token: SUI,
    } as any
    const tx = TransactionUtil.buildTransferLockTransaction(sdk, {
      lockId: POS_ID,
      to: VALID_ADDR,
    })
    const inputs = (tx.getData() as any).inputs
    const hasPureAddr = inputs.some((inp: any) => inp.$kind === 'Pure')
    expect(hasPureAddr).toBe(true)
    const objIds = inputs.map((inp: any) => inp.UnresolvedObject?.objectId).filter(Boolean)
    expect(objIds).not.toContain(VALID_ADDR)
  })

  test('APR and MathUtil formulas compute exact non-zero values', () => {
    // Realistic pool: per-block reward + fees < TVL must NOT truncate to 0
    const apr = estPoolAPR(new BN(1), new BN(1), new BN(0), new BN(1_000_000))
    expect(apr.gt(new BN(0))).toBe(true)

    const aprWithPrice1 = estPositionAPRWithDeltaMethod(
      0,
      -1000,
      1000,
      new BN('18446744073709551616'),
      new BN('1000000000'),
      9,
      6,
      9,
      9,
      9,
      2500,
      '1000000000000000000',
      '1000000000000000000',
      new BN('10000000000'),
      new BN('10000000'),
      '100000',
      '0',
      '0',
      '0',
      '1',
      '1',
      '1',
      '1',
      '1'
    )
    const aprWithPrice10 = estPositionAPRWithDeltaMethod(
      0,
      -1000,
      1000,
      new BN('18446744073709551616'),
      new BN('1000000000'),
      9,
      6,
      9,
      9,
      9,
      2500,
      '1000000000000000000',
      '1000000000000000000',
      new BN('10000000000'),
      new BN('10000000'),
      '100000',
      '0',
      '0',
      '0',
      '1',
      '10',
      '1',
      '1',
      '1'
    )
    expect(aprWithPrice1.feeAPR.gt(0)).toBe(true)
    // Higher coinBPrice raises posValidTVL, so feeAPR must decrease (previously divided by coinBPrice)
    expect(aprWithPrice10.feeAPR.lt(aprWithPrice1.feeAPR)).toBe(true)

    expect(MathUtil.checkMulDivRound(new BN(5), new BN(3), new BN(2), 64).toString()).toBe('8')
    expect(MathUtil.shiftRightRoundUp(new BN(1).shln(64)).toString()).toBe('1')
    expect(MathUtil.shiftRightRoundUp(new BN(1).shln(64).sub(new BN(1))).toString()).toBe('1')
  })

  test('initMainnetSDK and initTestnetSDK do not mutate exported default configs', () => {
    const origMainRpc = clmmMainnet.fullRpcUrl
    const origTestRpc = clmmTestnet.fullRpcUrl
    const customMain = initMainnetSDK('https://custom.mainnet.example', VALID_ADDR)
    const customTest = initTestnetSDK('https://custom.testnet.example', VALID_ADDR)
    expect(customMain.sdkOptions.fullRpcUrl).toBe('https://custom.mainnet.example')
    expect(customTest.sdkOptions.fullRpcUrl).toBe('https://custom.testnet.example')
    expect(clmmMainnet.fullRpcUrl).toBe(origMainRpc)
    expect(clmmTestnet.fullRpcUrl).toBe(origTestRpc)
  })

  test('Decimal config is isolated and internal helpers do not emit scientific notation', () => {
    BaseDecimal.config({ toExpPos: 20, toExpNeg: -3 })
    const id = BinMath.getBinIdFromPrice('1.5', 20, 9, 6)
    expect(typeof id).toBe('number')
    expect(fromDecimalsAmount('1', 9)).toBe('0.000000001')
  })

  test('objectAdapter uses toBase64 for gRPC content (showBcs) and hex.toBuffer works without CommonJS exports', () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const legacy = toLegacyObjectResponse({
      objectId: POOL_ID,
      type: '0x2::coin::Coin<0x2::sui::SUI>',
      version: '1',
      digest: 'abc',
      owner: { AddressOwner: VALID_ADDR },
      content: bytes,
    } as any)
    expect((legacy.data?.bcs as any)?.bcsBytes).toBe(toBase64(bytes))
    expect(bufferToHex(toBuffer('0x0a0b'))).toBe('0x0a0b')
    expect(bufferToHex(toBuffer(255))).toBe('0xff')
    expect(() => toBuffer(-1)).toThrow()
  })

  test('RpcModule rejects unsupported MoveModule/Package-only filter and maps dynamic field name/objectType', async () => {
    const mockGrpc: any = {
      listOwnedObjects: jest.fn(),
      listDynamicFields: jest.fn(async () => ({
        dynamicFields: [
          {
            $kind: 'DynamicField',
            fieldId: POOL_ID,
            valueType: '0x4a35::skip_list::Node<0x4a35::tick::Tick>',
            name: {
              type: '0x2::object::ID',
              bcs: new Uint8Array(32).fill(1),
            },
          },
        ],
        cursor: null,
        hasNextPage: false,
      })),
    }
    const rpc = new RpcModule({ network: 'mainnet', client: mockGrpc })
    await expect(
      rpc.getOwnedObjectsByPage(VALID_ADDR, { filter: { Package: POOL_ID } as any })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' })

    const page = await rpc.getDynamicFields({ parentId: POOL_ID })
    expect(page.data[0].objectType).toBe('0x4a35::skip_list::Node<0x4a35::tick::Tick>')
    expect(page.data[0].name.value).toBe(`0x${'01'.repeat(32)}`)
  })

  test('getTransactionBlock preserves event parsedJson/parsedBcs (not array indices 0, 1, ...)', async () => {
    const mockGrpc: any = {
      getTransaction: jest.fn(async () => ({
        $kind: 'Transaction',
        Transaction: {
          status: { success: true, error: null },
          effects: { status: { success: true, error: null } },
          events: [
            { eventType: '0x2::test::EventA', bcs: new Uint8Array([1]), json: { a: '1' } },
            { eventType: '0x2::test::EventB', bcs: new Uint8Array([2]), json: { b: '2' } },
          ],
        },
      })),
    }
    const rpc = new RpcModule({ network: 'mainnet', client: mockGrpc })
    const res = await rpc.getTransactionBlock({
      digest: '11111111111111111111111111111111',
      options: { showEvents: true, showEffects: true },
    })
    expect(res.events).toHaveLength(2)
    expect(res.events[0].parsedBcs).toBeNull()
    expect(res.events[0].parsedJson).toEqual({ a: '1' })
    expect(res.events[1].parsedBcs).toBeNull()
    expect(res.events[1].parsedJson).toEqual({ b: '2' })
  })

  test('foreign 20-digit Decimal instances are re-wrapped at 64-digit precision and toDecimalsAmount accepts any rounding mode', () => {
    const foreign = new BaseDecimal('100000.123456789123456')
    const fromForeign = TickMath.priceToSqrtPriceX64(foreign, 6, 9)
    const fromInternal = TickMath.priceToSqrtPriceX64(d('100000.123456789123456'), 6, 9)
    expect(fromForeign.toString()).toBe(fromInternal.toString())

    expect(toDecimalsAmount('1.0000001', 6, BaseDecimal.ROUND_UP)).toBe('1000001')
    expect(toDecimalsAmount('1.0000001', 6, BaseDecimal.ROUND_DOWN)).toBe('1000000')
  })

  test('createPoolTransactionPayload rejects equivalent short/padded same-coin pair', async () => {
    const sdk = initMainnetSDK()
    sdk.senderAddress = VALID_ADDR
    await expect(
      sdk.Pool.createPoolTransactionPayload({
        coinTypeA: '0x2::sui::SUI',
        coinTypeB: SUI,
        tick_spacing: 2,
        initialize_sqrt_price: '18446744073709551616',
        uri: '',
        amount_a: 0,
        amount_b: 0,
        fix_amount_a: true,
        tick_lower: -2,
        tick_upper: 2,
        slippage: 0.01,
      } as any)
    ).rejects.toThrow('canonical CLMM order')
  })

  test('buildCoinForAmount splits non-SUI coins accurately above Number.MAX_SAFE_INTEGER', () => {
    const tx = new Transaction()
    const amount = 9_007_199_254_740_992n // 2^53
    const balance = 9_007_199_254_740_993n // 2^53 + 1 (same IEEE-754 float as amount!)
    const built = TransactionUtil.buildCoinForAmount(
      tx,
      [{ coinAddress: USDC, coinObjectId: POOL_ID, balance }],
      amount,
      USDC,
      false,
      true
    )
    const splitCmds = tx.getData().commands.filter((cmd: any) => cmd.$kind === 'SplitCoins')
    expect(splitCmds).toHaveLength(1)
    expect(built.originalSplitedCoin).toBeDefined()
    expect(built.tragetCoinAmount).toBe(balance.toString())
  })

  test('fixSwapParams converts preswap string to BN and preserves gas-adjusted amount_limit for exact-out', async () => {
    const sdk = initMainnetSDK()
    sdk.Swap.preswap = jest.fn(async () => ({
      estimatedAmountIn: '900',
      estimatedAmountOut: '500',
    })) as any

    const exactIn = await TransactionUtil.fixSwapParams(
      sdk,
      {
        pool_id: POOL_ID,
        coinTypeA: SUI,
        coinTypeB: USDC,
        a2b: true,
        by_amount_in: true,
        amount: '950',
        amount_limit: '9999',
      },
      {
        byAmountIn: true,
        slippage: Percentage.fromDecimal(d(1)), // 1%
        decimalsA: 9,
        decimalsB: 6,
        swapTicks: [],
        currentPool: { current_sqrt_price: '1', coinTypeA: SUI, coinTypeB: USDC } as any,
      }
    )
    expect(exactIn.amount_limit).toBe('495')

    const exactOut = await TransactionUtil.fixSwapParams(
      sdk,
      {
        pool_id: POOL_ID,
        coinTypeA: SUI,
        coinTypeB: USDC,
        a2b: true,
        by_amount_in: false,
        amount: '600',
        amount_limit: '950',
      },
      {
        byAmountIn: false,
        slippage: Percentage.fromDecimal(d(1)),
        decimalsA: 9,
        decimalsB: 6,
        swapTicks: [],
        currentPool: { current_sqrt_price: '1', coinTypeA: SUI, coinTypeB: USDC } as any,
      }
    )
    expect(exactOut.amount_limit).toBe('950')
    expect(exactOut.amount).toBe('500')
  })

  test('collectFeeTransactionPayload does not mint orphan zero coins when inputCoinA/B are provided', async () => {
    const sdk = initMainnetSDK()
    sdk.senderAddress = VALID_ADDR
    const tx = new Transaction()
    const [coinA] = tx.splitCoins(tx.gas, [100])
    const [coinB] = tx.splitCoins(tx.gas, [200])
    await sdk.Position.collectFeeTransactionPayload(
      {
        pool_id: POOL_ID,
        pos_id: POS_ID,
        coinTypeA: SUI,
        coinTypeB: USDC,
      },
      tx,
      coinA,
      coinB
    )
    const zeroCalls = tx
      .getData()
      .commands.filter((cmd: any) => cmd.$kind === 'MoveCall' && cmd.MoveCall.function === 'zero')
    expect(zeroCalls).toHaveLength(0)
  })

  test('LockModule._parseFeeRewards supports both list/data schemas and keys by PoolID', async () => {
    const sdk = initMainnetSDK()
    sdk.fullClient.devInspectTransactionBlock = jest.fn(async () => ({
      error: null,
      events: [
        {
          type: '0x1::voter::ClaimableVotingFee',
          parsedBcs: {
            lock_id: POS_ID,
            data: {
              contents: [
                {
                  key: { name: SUI },
                  value: {
                    contents: [{ key: POOL_ID, value: '12345' }],
                  },
                },
              ],
            },
          },
        },
      ],
    })) as any

    const parsed = await sdk.Lock._parseFeeRewards(new Transaction())
    const poolCoins = parsed.get(POS_ID)?.get(POOL_ID)
    expect(poolCoins).toHaveLength(1)
    expect(poolCoins?.[0].token_addr).toBe(SUI)
    expect(poolCoins?.[0].amount).toBe('12345')
  })

  test('RpcModule rejects non-redundant MatchAll, clamps negative net gas, and decodes extended dynamic field names', async () => {
    const mockGrpc: any = {
      listOwnedObjects: jest.fn(),
      simulateTransaction: jest.fn(async () => ({
        $kind: 'Transaction',
        commandResults: [],
        Transaction: {
          status: { success: true, error: null },
          effects: {
            status: { success: true, error: null },
            gasUsed: { computationCost: '100', storageCost: '200', storageRebate: '5000' },
          },
          events: [],
        },
      })),
      listDynamicFields: jest.fn(async () => ({
        dynamicFields: [
          {
            $kind: 'DynamicField',
            fieldId: POOL_ID,
            valueType: 'u64',
            name: {
              type: '0x0000000000000000000000000000000000000000000000000000000000000001::string::String',
              bcs: bcs.string().serialize('hello').toBytes(),
            },
          },
          {
            $kind: 'DynamicField',
            fieldId: POS_ID,
            valueType: 'u64',
            name: {
              type: 'vector<0x2::object::ID>',
              bcs: new Uint8Array([0]),
            },
          },
        ],
        cursor: null,
        hasNextPage: false,
      })),
    }
    const rpc = new RpcModule({ network: 'mainnet', client: mockGrpc })
    await expect(
      rpc.getOwnedObjectsByPage(VALID_ADDR, {
        filter: { MatchAll: [{ StructType: SUI }, { Version: '1' }] } as any,
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' })

    const tx = new Transaction()
    tx.setSender(VALID_ADDR)
    expect(await rpc.calculationTxGas(tx)).toBe(100)

    const page = await rpc.getDynamicFields({ parentId: POOL_ID })
    expect(page.data[0].name.value).toBe('hello')
    expect(page.data[1].name.value).toBeUndefined()
  })

  test('serializeDynamicFieldName accepts padded canonical IDs and validateEndpoint enforces IPv6/mapped-IPv4 rules', () => {
    const paddedIdBytes = serializeDynamicFieldName({
      type: '0x0000000000000000000000000000000000000000000000000000000000000002::object::ID',
      value: POOL_ID,
    })
    expect(paddedIdBytes).toHaveLength(32)
    expect(() => serializeDynamicFieldName({ type: 'vector<0x2::object::ID>', value: [] })).toThrow(/unsupported dynamic field/)
    expect(validateEndpoint('https://fdrpc.sui.io')).toBe('https://fdrpc.sui.io/')
    expect(validateEndpoint('https://[fd::1]/')).toBe('https://[fd::1]/')
    expect(() => validateEndpoint('https://[fd00::1]/')).toThrow(/Private and loopback/)
    expect(() => validateEndpoint('https://[fe90::1]/')).toThrow(/Private and loopback/)
    expect(() => validateEndpoint('https://[::]/')).toThrow(/Private and loopback/)
    expect(() => validateEndpoint('https://[::ffff:127.0.0.1]/')).toThrow(/Private and loopback/)
    expect(() => validateEndpoint('https://[::ffff:169.254.169.254]/')).toThrow(/Private and loopback/)
  })

  test('CLMM computeSwapStep zero liquidity, updateFeeRate subtraction, ALMM weight guards, and APR scaling', () => {
    const step = computeSwapStep(new BN('1000'), new BN('900'), new BN(0), new BN('100'), new BN('2500'), true)
    expect(step.amountIn.toString()).toBe('0')
    expect(step.nextSqrtPrice.toString()).toBe('900')

    const clmm: any = {
      liquidity: new BN('1000000'),
      feeProtocolCoinA: new BN(0),
      feeProtocolCoinB: new BN(0),
      feeGrowthGlobalA: new BN(0),
      feeGrowthGlobalB: new BN(0),
    }
    ClmmPoolUtil.updateFeeRate(clmm, new BN('10000'), 0, 200000, true)
    expect(clmm.feeGrowthGlobalA.gt(new BN(0))).toBe(true)

    expect(autoFillYByWeight(10, 10, new BN(1000), new BN(0), new BN(0), [{ binId: 9, weight: 1_000_000 }]).toString()).toBe('0')
    expect(autoFillXByWeight(10, 10, new BN(1000), new BN(0), new BN(0), [{ binId: 11, weight: 1_000_000 }]).toString()).toBe('0')
    expect(toAmountBothSide(10, 10, new BN(1000), new BN(1000), new BN(0), new BN(0), [])).toEqual([])

    // Realistic small deposit ($100) must produce finite non-zero APR (no 2^128 Q64 mismatch)
    const smallDepositApr = estPositionAPRWithDeltaMethod(
      0,
      -1000,
      1000,
      new BN('18446744073709551616'),
      new BN('1000000000000'),
      6,
      6,
      9,
      9,
      9,
      2500,
      '100',
      '100',
      new BN('10000000000'),
      new BN('10000000000'),
      '100000',
      '0',
      '0',
      '0',
      '1',
      '1',
      '1',
      '1',
      '1'
    )
    expect(smallDepositApr.feeAPR.gt(0)).toBe(true)
    expect(smallDepositApr.feeAPR.isFinite()).toBe(true)

    // Out-of-range position must return 0 APR (not negative/cancelled TVL)
    const outOfRangeApr = estPositionAPRWithDeltaMethod(
      0,
      1000,
      2000,
      new BN('18446744073709551616'),
      new BN('1000000000000'),
      6,
      6,
      9,
      9,
      9,
      2500,
      '100',
      '0',
      new BN('10000000000'),
      new BN('10000000000'),
      '100000',
      '0',
      '0',
      '0',
      '1',
      '1.856',
      '1',
      '1',
      '1'
    )
    expect(outOfRangeApr.feeAPR.toString()).toBe('0')
  })

  test('RewarderModule.fetchPosFeeAmount([]) returns early without calling devInspect', async () => {
    const sdk = initMainnetSDK()
    const devInspectSpy = jest.spyOn(sdk.fullClient, 'devInspectTransactionBlock')
    expect(await sdk.Rewarder.fetchPosFeeAmount([])).toEqual([])
    expect(devInspectSpy).not.toHaveBeenCalled()
    devInspectSpy.mockRestore()
  })

  test('getOwnerCoinAssetsForTypes deduplicates short and padded coin types and Almm.buildPosition handles bin_count=0', async () => {
    const sdk = initMainnetSDK()
    const spy = jest.spyOn(sdk, 'getOwnerCoinAssets').mockResolvedValue([])
    await sdk.getOwnerCoinAssetsForTypes(VALID_ADDR, ['0x2::sui::SUI', SUI])
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()

    const pos = (sdk.Almm as any).buildPosition({
      data: {
        objectId: POS_ID,
        owner: { AddressOwner: VALID_ADDR },
        content: {
          dataType: 'moveObject',
          type: '0x1::position::Position',
          fields: {
            id: { id: POS_ID },
            pair_id: POOL_ID,
            bin_count: 0,
            bin_start: 100,
          },
        },
      },
    } as any)
    expect(pos.bin_real_ids).toEqual([])
  })

  test('pure TS almmPrice matches calc_almm reference vectors and Graph finds simple paths', () => {
    expect(get_storage_id_from_real_id(7787)).toBe(8396395)
    expect(get_real_id(8396395)).toBe(7787)
    const price = get_price_x128_from_real_id(get_real_id(8391240), 50)
    expect(price).toBe('170967668064246121537697181132590453180080978')
    expect(get_real_id_from_price_x128(price, 50)).toBe(get_real_id(8391240))
    // Avoid -0 for prices just below 1.0 and reject negative / >MAX_U256 / NaN bounds in O(1)
    expect(Object.is(get_real_id_from_price_x128(((1n << 128n) - 1n).toString(), 50), 0)).toBe(true)
    expect(() => get_real_id_from_price_x128('-1', 50)).toThrow(/ErrPriceOutOfRange/)
    expect(() => get_real_id_from_price_x128((1n << 256n).toString(), 50)).toThrow(/ErrPriceOutOfRange/)
    expect(() => get_real_id(Number.NaN)).toThrow(/ErrStorageIDTooBig/)
    expect(() => get_storage_id_from_real_id(Number.NaN)).toThrow(/ErrInvalidRealID/)

    // Bounded maxLength=3 DFS handles dense K_15 graph instantaneously
    const dense = new Graph<string>(false)
    const nodes = Array.from({ length: 15 }, (_, i) => new GraphVertex(`T${i}`))
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        dense.addEdge(new GraphEdge(nodes[i], nodes[j]))
      }
    }
    const boundedPaths = Array.from(dense.findAllPath(dense.getVertexByKey('T0'), dense.getVertexByKey('T1'), 3))
    expect(boundedPaths).toHaveLength(14) // 1 direct + 13 two-hop paths

    const g = new Graph<string>(false)
    const a = new GraphVertex('A')
    const b = new GraphVertex('B')
    const c = new GraphVertex('C')
    g.addEdge(new GraphEdge(a, b)).addEdge(new GraphEdge(b, c)).addEdge(new GraphEdge(a, c))
    const paths = Array.from(g.findAllPath(g.getVertexByKey('A'), g.getVertexByKey('C'))).map((p) =>
      p.map((v) => v.value).join('->')
    )
    expect(paths.sort()).toEqual(['A->B->C', 'A->C'])
  })

  test('toAmountsBothSideByStrategy never leaks dust into out-of-range bins', () => {
    const askBins = toAmountsBothSideByStrategy(100, 10, 105, 110, new BN(1003), new BN(0), new BN(0), new BN(0), StrategyType.Spot)
    expect(askBins.every((b) => b.binId >= 105 && b.binId <= 110)).toBe(true)

    const bidBins = toAmountsBothSideByStrategy(100, 10, 90, 95, new BN(0), new BN(1003), new BN(0), new BN(0), StrategyType.Spot)
    expect(bidBins.every((b) => b.binId >= 90 && b.binId <= 95)).toBe(true)
  })

  test('estLiquidityAndcoinAmountFromOneAmounts handles currentTick === upperTick and multi-method APR guards zero range', () => {
    const upperSqrtPrice = TickMath.tickIndexToSqrtPriceX64(1000)
    expect(() =>
      ClmmPoolUtil.estLiquidityAndcoinAmountFromOneAmounts(-1000, 1000, new BN(1000), true, true, 0.01, upperSqrtPrice)
    ).toThrow(/upper tick/)
    expect(estPositionAPRWithMultiMethod(10, 10, 10, 10).toString()).toBe('0')
  })

  test('SplitSwap decodes unsigned 128-bit two-complement negative liquidityNet safely', () => {
    const twoPow128 = 1n << 128n
    const negLiq = new BN((twoPow128 - 500_000n).toString())
    const tick100: any = {
      index: 100,
      sqrtPrice: TickMath.tickIndexToSqrtPriceX64(100),
      liquidityNet: negLiq,
      liquidityGross: new BN('500000'),
    }
    const swapper = new SplitSwap(
      new BN('1000000'),
      SplitUnit.HUNDRED,
      {
        coinTypeA: SUI,
        coinTypeB: USDC,
        current_sqrt_price: TickMath.tickIndexToSqrtPriceX64(0).toString(),
        current_tick_index: 0,
        fee_growth_global_a: '0',
        fee_growth_global_b: '0',
        fee_protocol_coin_a: '0',
        fee_protocol_coin_b: '0',
        fee_rate: 2500,
        liquidity: '1000000',
        tickSpacing: 10,
      } as any,
      false,
      true,
      [tick100]
    )
    const res = swapper.computeSwap()
    expect(res.amountOutArray[1].gte(new BN(0))).toBe(true)
  })

  test('BinMath and almmPrice coerce numeric strings while rejecting empty or non-numeric values', () => {
    const numPrice = BinMath.getPriceOfBinByBinId(100, 400, 9, 6)
    const strPrice = BinMath.getPriceOfBinByBinId('100' as any, '400' as any, 9, 6)
    expect(strPrice.toString()).toBe(numPrice.toString())

    const numNegPrice = BinMath.getPriceOfBinByBinId(-100, 400, 9, 6)
    const strNegPrice = BinMath.getPriceOfBinByBinId('-100' as any, ' 400 ' as any, 9, 6)
    expect(strNegPrice.toString()).toBe(numNegPrice.toString())

    expect(BinMath.getBinIdFromPrice(numPrice.toString(), '400' as any, 9, 6)).toBe(
      BinMath.getBinIdFromPrice(numPrice.toString(), 400, 9, 6)
    )

    for (const bad of ['', '   ', '400.5', '-1', '70000', 'abc', null, undefined, false, true, [], {}]) {
      expect(() => BinMath.getPriceOfBinByBinId(0, bad as any, 9, 6)).toThrow('ErrInvalidBinStep')
    }
  })
})
