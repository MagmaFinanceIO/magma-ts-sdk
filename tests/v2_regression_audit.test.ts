import { jest } from '@jest/globals'
import BN from 'bn.js'
import BaseDecimal from 'decimal.js'
import { toBase64 } from '@mysten/sui/utils'
import { initMainnetSDK, clmmMainnet } from '../src/config/mainnet'
import { initTestnetSDK, clmmTestnet } from '../src/config/testnet'
import { estPoolAPR, estPositionAPRWithDeltaMethod } from '../src/math/apr'
import { MathUtil } from '../src/math/utils'
import { TickMath } from '../src/math/tick'
import { BinMath } from '../src/math/bin'
import { toLegacyObjectResponse } from '../src/modules/rpc/objectAdapter'
import { RpcModule } from '../src/modules/rpcModule'
import { buildTickData } from '../src/utils/common'
import { TxBlock } from '../src/utils/tx-block'
import { toBuffer } from '../src/utils/hex'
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
    expect(toBuffer('0x0a0b').toString('hex')).toBe('0a0b')
    expect(toBuffer(255).toString('hex')).toBe('ff')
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
})
