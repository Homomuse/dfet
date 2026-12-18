export interface LibsodiumLoaderOptions {
  scriptUrl?: string;
  scriptUrls?: never;
}

export const LIBSODIUM_ASSET: Readonly<{
  url: string;
  sha256: string;
}>;

export function loadLibsodium(options?: LibsodiumLoaderOptions): Promise<any>;
