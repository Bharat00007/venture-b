// Worker thread for createSignedNdaPdf: drawing must not hold up other requests.
const { parentPort, workerData } = require('worker_threads');
const { renderNdaPdf } = require('./ndaPdfRenderer');

renderNdaPdf(workerData.html, workerData.meta).then((pdf) => parentPort.postMessage(pdf));
