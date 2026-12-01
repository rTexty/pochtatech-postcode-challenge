import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { validationError } from '../util.js';

const execute=promisify(execFile);

// Retain the original PDF as evidence. Only page one is rendered for inference.
export async function renderFirstPage(bytes,signal) {
  const directory=await mkdtemp(join(tmpdir(),'balance-pdf-'));
  try {
    const input=join(directory,'source.pdf'), output=join(directory,'page.jpg');
    await writeFile(input,bytes,{mode:0o600});
    const mac=process.platform==='darwin';
    const args=mac ? ['-s','format','jpeg','-Z','1400',input,'--out',output] :
      ['-f','1','-l','1','-singlefile','-scale-to','1400','-jpeg',input,join(directory,'page')];
    try {
      await execute(mac ? '/usr/bin/sips' : 'pdftoppm',args,{signal,timeout:10000,maxBuffer:65536,killSignal:'SIGKILL'});
    } catch (error) {
      if (error.code==='ENOENT') throw validationError('media','PDF first-page renderer is unavailable','unsupported_media',422);
      if (signal?.aborted) throw error;
      throw validationError('media','could not render the first PDF page','unsupported_media',422);
    }
    if ((await stat(output)).size>4*1024*1024) throw validationError('media','rendered PDF exceeds the image limit');
    const image=await readFile(output);
    if (image[0]!==255 || image[1]!==216) throw validationError('media','PDF did not render as an image','unsupported_media',422);
    return image.toString('base64');
  } finally { await rm(directory,{recursive:true,force:true}); }
}
