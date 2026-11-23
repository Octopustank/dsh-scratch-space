// Copy the hand-written client factory (no bundler) into the build output.
import { copyFileSync } from 'node:fs'
copyFileSync(new URL('../src/client.js', import.meta.url), new URL('../lib/client.js', import.meta.url))
