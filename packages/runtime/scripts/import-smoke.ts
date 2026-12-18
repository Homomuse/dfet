import { HomoEncCore } from '@dfet/core';
import { HomoEncCore as NodeHomoEncCore } from '@dfet/core/node';
import { HomoEncFile, HomoEncServiceV3 } from '@dfet/core/browser-file';
import { deriveShareKey, pqEncapsulate } from '@dfet/core/experimental';
import { P2PClient, ShareLinkGenerator } from '@dfet/runtime';
import { headlessOpen } from '@dfet/runtime/headless';
import type { HeadlessOpenOptions } from '@dfet/runtime/headless';

const publicCoreConstructor: typeof HomoEncCore = NodeHomoEncCore;
const fileConstructor: typeof HomoEncFile = HomoEncFile;
const serviceConstructor: typeof HomoEncServiceV3 = HomoEncServiceV3;
const runtimeConstructor: typeof P2PClient = P2PClient;
const generatorConstructor: typeof ShareLinkGenerator = ShareLinkGenerator;
const open = headlessOpen;
const derive = deriveShareKey;
const encapsulate = pqEncapsulate;
const options: HeadlessOpenOptions = { connectTimeoutMs: 1000, iceServers: [] };

void [publicCoreConstructor, fileConstructor, serviceConstructor, runtimeConstructor, generatorConstructor, open, derive, encapsulate, options];
