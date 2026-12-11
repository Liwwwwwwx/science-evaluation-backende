const { parentPort, workerData } = require('node:worker_threads');
const { parseGeometrySync } = require('./geometry-inspection');

(async () => {
  let result = parseGeometrySync(Buffer.from(workerData.body), workerData.type);
  if (result && typeof result.then === 'function') result = await result;
  parentPort.postMessage(result);
})().catch(error => {
  parentPort.postMessage({ status: 'geometry_unverified', reportKind: 'geometry_basic', source: 'programmatic_geometry_inspection', format: workerData.type, units: null,
    inspection: '程序生成的基础几何检查（只读解析，不能单独证明设计符合要求）', limitations: ['解析线程异常，未取得可靠几何结果'], reason: '几何解析线程异常退出，未取得可靠结果', errorCode: error?.code || 'GEOMETRY_WORKER_FAILED' });
});
