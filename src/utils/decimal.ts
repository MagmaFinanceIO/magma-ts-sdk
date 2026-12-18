import { Decimal as BaseDecimal } from 'decimal.js'

const Decimal = BaseDecimal.clone({
  precision: 64,
  rounding: BaseDecimal.ROUND_DOWN,
  toExpNeg: -64,
  toExpPos: 64,
})

// eslint-disable-next-line @typescript-eslint/no-redeclare
type Decimal = BaseDecimal

// eslint-disable-next-line @typescript-eslint/no-namespace, @typescript-eslint/no-redeclare
namespace Decimal {
  export type Instance = BaseDecimal.Instance
  export type Value = BaseDecimal.Value
  export type Rounding = BaseDecimal.Rounding
}

export default Decimal
