const SCALE_OFFSET = 128n
const SCALE = 1n << SCALE_OFFSET
const BASIS_POINT_MAX = 10000n
const LOG_SCALE_OFFSET = 127n
const LOG_SCALE = 1n << LOG_SCALE_OFFSET
const LOG_SCALE_SQUARED = LOG_SCALE * LOG_SCALE
const MAX_U256 = (1n << 256n) - 1n
const MAX_U128 = (1n << 128n) - 1n
const MAX_U64 = (1n << 64n) - 1n
const MAX_U32 = (1n << 32n) - 1n
const MAX_U16 = (1n << 16n) - 1n
const MAX_U8 = (1n << 8n) - 1n
const MAX_U4 = (1n << 4n) - 1n
const REAL_ID_SHIFT = 1 << 23 // 8388608

function mostSignificantBit(bits: bigint): bigint {
  let x = bits
  let msb = 0n
  if (x > MAX_U128) {
    x >>= 128n
    msb = 128n
  }
  if (x > MAX_U64) {
    x >>= 64n
    msb += 64n
  }
  if (x > MAX_U32) {
    x >>= 32n
    msb += 32n
  }
  if (x > MAX_U16) {
    x >>= 16n
    msb += 16n
  }
  if (x > MAX_U8) {
    x >>= 8n
    msb += 8n
  }
  if (x > MAX_U4) {
    x >>= 4n
    msb += 4n
  }
  if (x > 3n) {
    x >>= 2n
    msb += 2n
  }
  if (x > 1n) {
    msb += 1n
  }
  return msb
}

function log2U128x128(input: bigint): [bigint, boolean] {
  let x = input
  if (x === 0n) {
    throw new Error('ErrLogUnderflow')
  }
  if (x < 0n || x > MAX_U256) {
    throw new Error('ErrPriceOutOfRange')
  }
  if (x === 1n) {
    return [128n << SCALE_OFFSET, false]
  }

  x >>= 1n

  let signPositive: boolean
  if (x >= LOG_SCALE) {
    signPositive = true
  } else {
    x = LOG_SCALE_SQUARED / x
    signPositive = false
  }

  const n = mostSignificantBit(x >> LOG_SCALE_OFFSET)
  let result = n << LOG_SCALE_OFFSET
  let y = x >> n
  if (y !== LOG_SCALE) {
    let delta = 1n << (LOG_SCALE_OFFSET - 1n)
    const threshold = 1n << (LOG_SCALE_OFFSET + 1n)
    while (delta > 0n) {
      y = (y * y) >> LOG_SCALE_OFFSET
      if (y >= threshold) {
        result += delta
        y >>= 1n
      }
      delta >>= 1n
    }
  }

  return [result << 1n, signPositive]
}

function powU128x128(x: bigint, y: number): bigint {
  let invert = false
  if (x === 0n) {
    return 0n
  }
  if (y === 0) {
    return SCALE
  }

  const absY = Math.abs(Math.trunc(y))
  if (y < 0) {
    invert = !invert
  }

  let result = 0n
  if (absY < 0x100000) {
    result = SCALE
    let squared = x
    if (x > SCALE - 1n) {
      squared = MAX_U256 / squared
      invert = !invert
    }

    for (let bit = 0; bit < 20; bit += 1) {
      if ((absY & (1 << bit)) !== 0) {
        result = (result * squared) >> SCALE_OFFSET
      }
      if (bit < 19) {
        squared = (squared * squared) >> SCALE_OFFSET
      }
    }
  }

  if (result === 0n) {
    throw new Error('ErrPowUnderflow')
  }

  return invert ? MAX_U256 / result : result
}

function coerceNumericInput(value: number | string): number {
  if (typeof value === 'number') {
    return value
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) {
      return Number.NaN
    }
    return Number(trimmed)
  }
  return Number.NaN
}

function getBase(binStep: number): bigint {
  const step = coerceNumericInput(binStep)
  if (!Number.isInteger(step) || step < 0 || step > 0xffff) {
    throw new Error('ErrInvalidBinStep')
  }
  return SCALE + (BigInt(step) << SCALE_OFFSET) / BASIS_POINT_MAX
}

export function get_storage_id_from_real_id(id: number): number {
  const numId = coerceNumericInput(id)
  if (!Number.isFinite(numId)) {
    throw new Error('ErrInvalidRealID')
  }
  const intId = Math.trunc(numId)
  const storageId = intId >= 0 ? intId + REAL_ID_SHIFT : REAL_ID_SHIFT - Math.abs(intId)
  if (storageId < 0 || storageId >= REAL_ID_SHIFT * 2) {
    throw new Error('ErrStorageIDTooBig')
  }
  return storageId
}

export function get_real_id(storage_id: number): number {
  const numSid = coerceNumericInput(storage_id)
  if (!Number.isFinite(numSid)) {
    throw new Error('ErrStorageIDTooBig')
  }
  const sid = Math.trunc(numSid)
  if (sid < 0 || sid >= REAL_ID_SHIFT * 2) {
    throw new Error('ErrStorageIDTooBig')
  }
  if (sid >= REAL_ID_SHIFT) {
    return sid - REAL_ID_SHIFT
  }
  return -(REAL_ID_SHIFT - sid)
}

export function get_price_x128_from_real_id(real_id: number, bin_step: number): string {
  const storageId = get_storage_id_from_real_id(real_id)
  const base = getBase(bin_step)
  const exp = get_real_id(storageId)
  return powU128x128(base, exp).toString()
}

export function get_real_id_from_price_x128(price_x128: string, bin_step: number): number {
  const price = BigInt(price_x128)
  if (price === 0n) {
    throw new Error('ErrLogUnderflow')
  }
  if (price < 0n || price > MAX_U256) {
    throw new Error('ErrPriceOutOfRange')
  }
  const base = getBase(bin_step)
  const [priceAbs, pricePositive] = log2U128x128(price)
  const [baseAbs, basePositive] = log2U128x128(base)
  if (baseAbs === 0n) {
    throw new Error('ErrInvalidBinStep')
  }
  const realIdAbs = priceAbs / baseAbs
  if (realIdAbs >> 32n !== 0n) {
    throw new Error('ErrSafe32')
  }
  const absNum = Number(realIdAbs)
  if (absNum === 0) {
    return 0
  }
  return pricePositive !== basePositive ? -absNum : absNum
}
