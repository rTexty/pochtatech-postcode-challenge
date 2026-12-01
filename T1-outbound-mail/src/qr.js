import QRCode from './vendor/qr/index.js';
import levels from './vendor/qr/QRErrorCorrectLevel.js';

export function renderQr(payload) {
  const code = new QRCode(-1, levels.M);
  code.addData(payload);
  code.make();
  const border = 4;
  const side = code.getModuleCount();
  const draws = [];
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      if (code.isDark(y, x)) draws.push(`M${x+border} ${y+border}h1v1h-1z`);
    }
  }
  const size = side + 2 * border;
  return `<svg role="img" aria-label="Проверочный QR-код паспорта" xmlns="http://www.w3.org/2000/svg" width="164" height="164" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path fill="#101820" d="${draws.join('')}"/></svg>`;
}
