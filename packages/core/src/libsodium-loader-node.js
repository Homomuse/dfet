import sodium from 'libsodium-wrappers-sumo';

let sodiumInstance = null;
let initializationPromise = null;

export async function loadLibsodium() {
  if (sodiumInstance) return sodiumInstance;
  if (!initializationPromise) {
    initializationPromise = (async () => {
      await sodium.ready;
      sodiumInstance = sodium;
      return sodium;
    })();
  }
  try {
    return await initializationPromise;
  } catch (error) {
    initializationPromise = null;
    throw error;
  }
}
