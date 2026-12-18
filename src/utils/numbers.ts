import Decimal from './decimal'

export function d(value?: Decimal.Value): Decimal.Instance {
  if (Decimal.isDecimal(value) && value.constructor === Decimal) {
    return value as Decimal
  }

  return new Decimal(value === undefined ? 0 : value)
}

export function decimalsMultiplier(decimals?: Decimal.Value): Decimal.Instance {
  return d(10).pow(d(decimals).abs())
}

export function toDecimalsAmount(
  amount: number | string,
  decimals: number | string,
  rounding: Decimal.Rounding = Decimal.ROUND_DOWN
): string {
  return d(amount)
    .mul(decimalsMultiplier(d(decimals)))
    .toFixed(0, rounding)
    .toString()
}

export function asUintN(int: bigint, bits = 32): string {
  return BigInt.asUintN(bits, BigInt(int)).toString()
}

export function asIntN(int: bigint, bits = 32): number {
  return Number(BigInt.asIntN(bits, BigInt(int)))
}

export function fromDecimalsAmount(amount: number | string, decimals: number | string): string {
  return d(amount)
    .div(decimalsMultiplier(d(decimals)))
    .toString()
}

export function convertScientificToDecimal(numStr?: string, precision = 9): string {
  if (numStr === undefined) return ''

  const match = numStr.match(/^([+-]?)(\d+)(?:\.(\d*))?[eE]([+-]?\d+)$/)
  if (!match) return numStr

  const [, sign, whole, fraction = '', exponentString] = match
  const exponent = Number(exponentString)
  if (!Number.isSafeInteger(exponent)) return numStr

  const digits = whole + fraction
  const decimalIndex = whole.length + exponent
  let integerPart: string
  let fractionPart: string

  if (decimalIndex <= 0) {
    integerPart = '0'
    fractionPart = `${'0'.repeat(-decimalIndex)}${digits}`
  } else if (decimalIndex >= digits.length) {
    integerPart = `${digits}${'0'.repeat(decimalIndex - digits.length)}`
    fractionPart = ''
  } else {
    integerPart = digits.slice(0, decimalIndex)
    fractionPart = digits.slice(decimalIndex)
  }

  const fractionLimit = Math.max(0, Math.trunc(precision))
  fractionPart = fractionPart.slice(0, fractionLimit)
  const result = fractionPart.length > 0 ? `${integerPart}.${fractionPart}` : integerPart
  return sign === '-' ? `-${result}` : result
}
