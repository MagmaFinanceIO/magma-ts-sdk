import BN from 'bn.js'
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519'
import { Secp256k1Keypair } from '@mysten/sui/keypairs/secp256k1'
import { SuiObjectResponse } from '@mysten/sui/jsonRpc'
import { fromBase64, fromHex } from '@mysten/sui/utils'
import { ClmmPositionStatus, Pool, Position, PositionReward, Rewarder } from '../types'
import { MathUtil } from '../math'
import { NFT } from '../types/sui'
import { extractStructTagFromType } from './contracts'
import { TickData } from '../types/clmmpool'
import { asIntN } from './numbers'
import {
  getMoveObjectType,
  getObjectDeletedResponse,
  getObjectDisplay,
  getObjectFields,
  getObjectId,
  getObjectNotExistsResponse,
  getObjectOwner,
} from './objects'
import { ClmmpoolsError, PoolErrorCode, PositionErrorCode } from '../errors/errors'

/**
 * Converts a secret key in string or Uint8Array format to an Ed25519 key pair.
 * @param {string|Uint8Array} secretKey - The secret key to convert.
 * @param {string} ecode - The encoding of the secret key ('hex' or 'base64'). Defaults to 'hex'.
 * @returns {Ed25519Keypair} - Returns the Ed25519 key pair.
 */
export function secretKeyToEd25519Keypair(secretKey: string | Uint8Array, ecode: 'hex' | 'base64' = 'hex'): Ed25519Keypair {
  if (secretKey instanceof Uint8Array) {
    return Ed25519Keypair.fromSecretKey(new Uint8Array(secretKey))
  }

  const hexKey = ecode === 'hex' ? fromHex(secretKey) : fromBase64(secretKey)
  return Ed25519Keypair.fromSecretKey(hexKey)
}

/**
 * Converts a secret key in string or Uint8Array format to a Secp256k1 key pair.
 * @param {string|Uint8Array} secretKey - The secret key to convert.
 * @param {string} ecode - The encoding of the secret key ('hex' or 'base64'). Defaults to 'hex'.
 * @returns {Ed25519Keypair} - Returns the Secp256k1 key pair.
 */
export function secretKeyToSecp256k1Keypair(secretKey: string | Uint8Array, ecode: 'hex' | 'base64' = 'hex'): Secp256k1Keypair {
  if (secretKey instanceof Uint8Array) {
    return Secp256k1Keypair.fromSecretKey(new Uint8Array(secretKey))
  }
  const hexKey = ecode === 'hex' ? fromHex(secretKey) : fromBase64(secretKey)
  return Secp256k1Keypair.fromSecretKey(hexKey)
}

/**
 * Builds a pool name based on two coin types and tick spacing.
 * @param {string} coin_type_a - The type of the first coin.
 * @param {string} coin_type_b - The type of the second coin.
 * @param {string} tick_spacing - The tick spacing of the pool.
 * @returns {string} - The name of the pool.
 */
function buildPoolName(coin_type_a: string, coin_type_b: string, tick_spacing: string) {
  const coinNameA = extractStructTagFromType(coin_type_a).name
  const coinNameB = extractStructTagFromType(coin_type_b).name
  return `${coinNameA}-${coinNameB}[${tick_spacing}]`
}

/**
 * Builds a Pool object based on a SuiObjectResponse.
 * @param {SuiObjectResponse} objects - The SuiObjectResponse containing information about the pool.
 * @returns {Pool} - The built Pool object.
 */
export function unwrapMoveValue(value: any): any {
  return value && typeof value === 'object' && 'fields' in value ? value.fields : value
}

export function getMoveIdValue(value: any): string {
  const unwrapped = unwrapMoveValue(value)
  if (typeof unwrapped === 'string') return unwrapped
  const id = unwrapMoveValue(unwrapped?.id ?? unwrapped)
  if (typeof id === 'string') return id
  return id?.id ?? ''
}

export function getMoveTypeName(value: any): string {
  const unwrapped = unwrapMoveValue(value)
  const name = typeof unwrapped === 'string' ? unwrapped : unwrapped?.name ?? ''
  return name.includes('::') && !name.startsWith('0x') ? `0x${name}` : name
}

export function getMoveBits(value: any): string | number | bigint {
  const unwrapped = unwrapMoveValue(value)
  return unwrapped && typeof unwrapped === 'object' && 'bits' in unwrapped ? unwrapped.bits : unwrapped
}

export function buildPool(objects: SuiObjectResponse): Pool {
  const type = getMoveObjectType(objects) as string
  const formatType = extractStructTagFromType(type)
  const fields = getObjectFields(objects)
  if (fields == null) {
    throw new ClmmpoolsError(`Pool id ${getObjectId(objects)} not exists.`, PoolErrorCode.InvalidPoolObject)
  }

  const rewardManager = unwrapMoveValue(fields.rewarder_manager)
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

  const positionManager = unwrapMoveValue(fields.position_manager)
  const positions = unwrapMoveValue(positionManager.positions)
  const tickManager = unwrapMoveValue(fields.tick_manager)
  const ticks = unwrapMoveValue(tickManager.ticks)

  const pool: Pool = {
    poolAddress: getObjectId(objects),
    poolType: type,
    coinTypeA: formatType.type_arguments[0],
    coinTypeB: formatType.type_arguments[1],
    coinAmountA: fields.coin_a,
    coinAmountB: fields.coin_b,
    current_sqrt_price: fields.current_sqrt_price,
    current_tick_index: asIntN(BigInt(getMoveBits(fields.current_tick_index))),
    fee_growth_global_a: fields.fee_growth_global_a,
    fee_growth_global_b: fields.fee_growth_global_b,
    fee_protocol_coin_a: fields.fee_protocol_coin_a,
    fee_protocol_coin_b: fields.fee_protocol_coin_b,
    fee_rate: fields.fee_rate,
    is_pause: fields.is_pause,
    liquidity: fields.liquidity,
    position_manager: {
      positions_handle: getMoveIdValue(positions.id),
      size: positions.size,
    },
    rewarder_infos: rewarders,
    rewarder_last_updated_time: rewardManager.last_updated_time,
    tickSpacing: fields.tick_spacing,
    ticks_handle: getMoveIdValue(ticks.id),
    uri: fields.url,
    index: Number(fields.index),
    name: '',
  }
  pool.name = buildPoolName(pool.coinTypeA, pool.coinTypeB, pool.tickSpacing)
  return pool
}

/**
 * Builds an NFT object based on a response containing information about the NFT.
 * @param {any} objects - The response containing information about the NFT.
 * @returns {NFT} - The built NFT object.
 */
export function buildNFT(objects: any): NFT {
  const fields = getObjectDisplay(objects).data as Record<string, string> | null
  const nft: NFT = {
    creator: '',
    description: '',
    image_url: '',
    link: '',
    name: '',
    project_url: '',
  }
  if (fields) {
    nft.creator = fields.creator
    nft.description = fields.description
    nft.image_url = fields.image_url
    nft.link = fields.link
    nft.name = fields.name
    nft.project_url = fields.project_url
  }
  return nft
}

/** Builds a Position object based on a SuiObjectResponse.
 * @param {SuiObjectResponse} object - The SuiObjectResponse containing information about the position.
 * @returns {Position} - The built Position object.
 */
export function buildPosition(object: SuiObjectResponse): Position {
  if (object.error != null || object.data?.content?.dataType !== 'moveObject') {
    throw new ClmmpoolsError(`Position not exists. Get Position error:${object.error}`, PositionErrorCode.InvalidPositionObject)
  }

  let nft: NFT = {
    creator: '',
    description: '',
    image_url: '',
    link: '',
    name: '',
    project_url: '',
  }

  let position = {
    ...nft,
    pos_object_id: '',
    owner: '',
    type: '',
    coin_type_a: '',
    coin_type_b: '',
    liquidity: '',
    tick_lower_index: 0,
    tick_upper_index: 0,
    index: 0,
    pool: '',
    reward_amount_owed_0: '0',
    reward_amount_owed_1: '0',
    reward_amount_owed_2: '0',
    reward_growth_inside_0: '0',
    reward_growth_inside_1: '0',
    reward_growth_inside_2: '0',
    fee_growth_inside_a: '0',
    fee_owed_a: '0',
    fee_growth_inside_b: '0',
    fee_owed_b: '0',
    position_status: ClmmPositionStatus.Exists,
  }
  let fields = getObjectFields(object)
  if (fields) {
    const type = getMoveObjectType(object) as string
    const ownerWarp = getObjectOwner(object) as {
      AddressOwner: string
    }

    if ('nft' in fields) {
      fields = unwrapMoveValue(fields.nft)
      nft.description = fields.description as string
      nft.name = fields.name
      nft.link = fields.url
    } else {
      nft = buildNFT(object)
    }

    position = {
      ...nft,
      pos_object_id: getMoveIdValue(fields.id),
      owner: ownerWarp.AddressOwner,
      type,
      liquidity: fields.liquidity,
      coin_type_a: getMoveTypeName(fields.coin_type_a),
      coin_type_b: getMoveTypeName(fields.coin_type_b),
      tick_lower_index: asIntN(BigInt(getMoveBits(fields.tick_lower_index))),
      tick_upper_index: asIntN(BigInt(getMoveBits(fields.tick_upper_index))),
      index: fields.index,
      pool: fields.pool,
      reward_amount_owed_0: '0',
      reward_amount_owed_1: '0',
      reward_amount_owed_2: '0',
      reward_growth_inside_0: '0',
      reward_growth_inside_1: '0',
      reward_growth_inside_2: '0',
      fee_growth_inside_a: '0',
      fee_owed_a: '0',
      fee_growth_inside_b: '0',
      fee_owed_b: '0',
      position_status: ClmmPositionStatus.Exists,
      name: fields.name,
    }
  }

  const deletedResponse = getObjectDeletedResponse(object)
  if (deletedResponse) {
    position.pos_object_id = deletedResponse.objectId
    position.position_status = ClmmPositionStatus.Deleted
  }
  const objectNotExistsResponse = getObjectNotExistsResponse(object)
  if (objectNotExistsResponse) {
    position.pos_object_id = objectNotExistsResponse
    position.position_status = ClmmPositionStatus.NotExists
  }

  return position
}

/**
 * Builds a PositionReward object based on a response containing information about the reward.
 * @param {any} fields - The response containing information about the reward.
 * @returns {PositionReward} - The built PositionReward object.
 */
export function buildPositionReward(fields: any): PositionReward {
  const rewarders = {
    reward_amount_owed_0: '0',
    reward_amount_owed_1: '0',
    reward_amount_owed_2: '0',
    reward_growth_inside_0: '0',
    reward_growth_inside_1: '0',
    reward_growth_inside_2: '0',
  }
  fields = 'fields' in fields ? fields.fields : fields

  fields.rewards.forEach((item: any, index: number) => {
    const { amount_owned, growth_inside } = 'fields' in item ? item.fields : item
    if (index === 0) {
      rewarders.reward_amount_owed_0 = amount_owned
      rewarders.reward_growth_inside_0 = growth_inside
    } else if (index === 1) {
      rewarders.reward_amount_owed_1 = amount_owned
      rewarders.reward_growth_inside_1 = growth_inside
    } else if (index === 2) {
      rewarders.reward_amount_owed_2 = amount_owned
      rewarders.reward_growth_inside_2 = growth_inside
    }
  })

  const tick_lower_index = 'fields' in fields.tick_lower_index ? fields.tick_lower_index.fields.bits : fields.tick_lower_index.bits
  const tick_upper_index = 'fields' in fields.tick_upper_index ? fields.tick_upper_index.fields.bits : fields.tick_upper_index.bits

  const possition: PositionReward = {
    liquidity: fields.liquidity,
    tick_lower_index: asIntN(BigInt(tick_lower_index)),
    tick_upper_index: asIntN(BigInt(tick_upper_index)),
    ...rewarders,
    fee_growth_inside_a: fields.fee_growth_inside_a,
    fee_owed_a: fields.fee_owned_a,
    fee_growth_inside_b: fields.fee_growth_inside_b,
    fee_owed_b: fields.fee_owned_b,
    pos_object_id: fields.position_id,
  }
  return possition
}

/**
 * Builds a TickData object based on a response containing information about tick data.
 * It must check if the response contains the required fields.
 * @param {SuiObjectResponse} objects - The response containing information about tick data.
 * @returns {TickData} - The built TickData object.
 */
export function buildTickData(objects: SuiObjectResponse): TickData {
  if (objects.error != null || objects.data?.content?.dataType !== 'moveObject') {
    throw new ClmmpoolsError(`Tick not exists. Get tick data error:${objects.error}`, PoolErrorCode.InvalidTickObject)
  }

  const fields = getObjectFields(objects)
  const outerValue = unwrapMoveValue(fields?.value)
  const valueItem = unwrapMoveValue(outerValue?.value ?? outerValue)
  if (!valueItem) {
    throw new ClmmpoolsError(`Tick not exists. Invalid tick fields for ${getObjectId(objects)}`, PoolErrorCode.InvalidTickObject)
  }
  const possition: TickData = {
    objectId: getObjectId(objects),
    index: asIntN(BigInt(getMoveBits(valueItem.index))),
    sqrtPrice: new BN(valueItem.sqrt_price),
    liquidityNet: new BN(String(getMoveBits(valueItem.liquidity_net))),
    liquidityGross: new BN(valueItem.liquidity_gross),
    feeGrowthOutsideA: new BN(valueItem.fee_growth_outside_a),
    feeGrowthOutsideB: new BN(valueItem.fee_growth_outside_b),
    rewardersGrowthOutside: valueItem.rewards_growth_outside,
  }

  return possition
}

/**
 * Builds a TickData object based on a given event's fields.
 * @param {any} fields - The fields of an event.
 * @returns {TickData} - The built TickData object.
 * @throws {Error} If any required field is missing.
 */
export function buildTickDataByEvent(fields: any): TickData {
  if (
    !fields ||
    !fields.index ||
    !fields.sqrt_price ||
    !fields.liquidity_net ||
    !fields.liquidity_gross ||
    !fields.fee_growth_outside_a ||
    !fields.fee_growth_outside_b
  ) {
    throw new ClmmpoolsError(`Invalid tick fields.`, PoolErrorCode.InvalidTickFields)
  }

  // It's assumed that asIntN is a function that converts a BigInt to an integer.
  const index = asIntN(BigInt(getMoveBits(fields.index)))
  const sqrtPrice = new BN(fields.sqrt_price)
  const liquidityNet = new BN(String(getMoveBits(fields.liquidity_net)))
  const liquidityGross = new BN(fields.liquidity_gross)
  const feeGrowthOutsideA = new BN(fields.fee_growth_outside_a)
  const feeGrowthOutsideB = new BN(fields.fee_growth_outside_b)
  const rewardersGrowthOutside = fields.rewards_growth_outside || []

  const tick: TickData = {
    objectId: '',
    index,
    sqrtPrice,
    liquidityNet,
    liquidityGross,
    feeGrowthOutsideA,
    feeGrowthOutsideB,
    rewardersGrowthOutside,
  }

  return tick
}

export function buildClmmPositionName(pool_index: number, position_index: number): string {
  return `Magma LP | Pool${pool_index}-${position_index}`
}
