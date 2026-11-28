import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';

await build({entryPoints:['worker/index.js'],bundle:true,format:'esm',platform:'neutral',target:'es2022',
  mainFields:['module','main'],outfile:'dist/server/index.js',
  loader:{'.html':'text','.css':'text','.browser':'text','.webmanifest':'text','.jpg':'binary','.png':'binary'},logLevel:'info'});
await mkdir('dist/.openai',{recursive:true});
const hostingConfig=existsSync('.openai/hosting.json')?'.openai/hosting.json':'.openai/hosting.example.json';
await copyFile(hostingConfig,'dist/.openai/hosting.json');
