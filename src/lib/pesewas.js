// Checkout totals are already priced to two decimal places. Multiplying
// alone can leave a fraction (e.g. 5.10 * 100 is 509.99999999999994).
export const toPesewas = (cedis) => Math.round(cedis * 100);
