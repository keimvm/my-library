/** Wrangler bundles `.bin` files as data modules. */
declare module '*.bin' {
  const data: ArrayBuffer;
  export default data;
}
