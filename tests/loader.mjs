export async function resolve(specifier, context, next) {
  if (specifier === 'sdk' || specifier.startsWith('sdk/')) {
    return {
      url: new URL('./mock-sdk.js', import.meta.url).href,
      shortCircuit: true,
    };
  }
  return next(specifier, context);
}
