// The smart-account kit and the Stellar SDK use Node's Buffer. Imported first
// in main.tsx, before anything that touches them.
import { Buffer } from "buffer";

globalThis.Buffer ??= Buffer;
