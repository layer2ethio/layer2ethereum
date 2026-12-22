// The only place the public name lives. Crate and package names stay neutral.
export const BRAND = Object.freeze({ name: 'Layer 2 Ethereum', ticker: 'L2E' });
// The bridged asset is a separate thing from the project token and is always called wrapped SOL.
export const WRAPPED_ASSET = Object.freeze({ name: 'Wrapped SOL (Layer 2 Ethereum)', symbol: 'wSOL', decimals: 9 });
