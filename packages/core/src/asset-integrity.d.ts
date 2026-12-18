export interface VerifiedAsset {
  bytes: ArrayBuffer;
  url: string;
  sha256: string;
}

export function fetchVerifiedAsset(options: {
  url: string;
  expectedSha256: string;
}): Promise<VerifiedAsset>;
