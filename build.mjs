import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';

const options={bundle:true,format:'esm',platform:'neutral',target:'es2022',mainFields:['module','main'],
  loader:{'.html':'text','.css':'text','.browser':'text','.webmanifest':'text','.jpg':'binary','.png':'binary'},logLevel:'info'};
await Promise.all([
  build({...options,entryPoints:['worker/index.js'],outfile:'dist/server/index.js'}),
  build({...options,entryPoints:['worker/standalone.js'],outfile:'dist/cloudflare/index.js'})
]);
await mkdir('dist/.openai',{recursive:true});
const hostingConfig=existsSync('.openai/hosting.json')?'.openai/hosting.json':'.openai/hosting.example.json';
await copyFile(hostingConfig,'dist/.openai/hosting.json');
