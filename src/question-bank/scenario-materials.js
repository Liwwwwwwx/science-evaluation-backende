const { randomInt } = require('node:crypto');
const { TeamServiceError } = require('../errors');

const specFilename = 'thermal-specification.pdf';
function specContent(power, limit, width, depth, height) {
  return [
    ['Electronic enclosure - simulated design specification', '1. Rated operating conditions',
      'Continuous heat dissipation: ' + power + ' W', 'Maximum chip temperature: ' + limit + ' deg C'].join('\n'),
    ['2. Mechanical envelope', 'Available space (W x D x H): ' + [width, depth, height].join(' x ') + ' mm',
      'Mounting holes: 4', 'Hole centre spacing: pending supplier confirmation'].join('\n'),
  ].join('\f');
}

function specParameters(content) {
  if (typeof content !== 'string') return null;
  const power = /Continuous heat dissipation: (\d{2}) W/.exec(content);
  const limit = /Maximum chip temperature: (\d{2}) deg C/.exec(content);
  const size = /Available space \(W x D x H\): (\d{2}) x (\d{2}) x (\d{2}) mm/.exec(content);
  if (!power || !limit || !size) return null;
  const values = [power[1], limit[1], ...size.slice(1)];
  return specContent(...values) === content ? values : null;
}

function isThermalSpecAttachment(file) {
  return file?.filename === specFilename && specParameters(file.content) !== null;
}

function prepareScenarioMaterial(template) {
  if (template === undefined || template === 'auto') return null;
  if (template === 'thermal-spec') return {
    kind: 'attachment', filename: specFilename, description: '模拟电子盒规格书（2 页）',
    content: specContent(randomInt(12, 31), randomInt(70, 91), randomInt(70, 96), randomInt(46, 66), randomInt(15, 26)),
  };
  if (template !== 'thermal-series') throw new TeamServiceError(400, 'SCENARIO_TEMPLATE_INVALID', '请选择有效的随题材料模板');
  const lines = ['case_id,time_s,power_W,ambient_C,sensor_C'];
  const basePower = randomInt(10, 20);
  for (let run = 0; run < 3; run++) {
    const ambient = 22 + run * 2;
    const power = basePower + run * 3;
    for (let time = 0; time <= 300; time += 30) {
      const temp = ambient + 1.8 * power * (1 - Math.exp(-time / 90));
      lines.push([run + 1, time, power, ambient, temp.toFixed(2)].join(','));
    }
  }
  return { kind: 'attachment', filename: 'simulated-thermal-series.csv',
    description: '三组恒功率工况的模拟温度记录，时间单位为秒', content: lines.join('\n') };
}

function materialReference(material) {
  if (isThermalSpecAttachment(material)) {
    const [power, limit, width, depth, height] = specParameters(material.content);
    return `规格书第 1 页为 ${power} W、${limit} °C，第 2 页可用空间为 ${width} × ${depth} × ${height} mm，4 个安装孔，孔距待确认。`;
  }
  if (material?.filename === 'simulated-thermal-series.csv') {
    const rows = material.content.split('\n').slice(1).map(line => line.split(','));
    return `CSV 有 3 个工况、${rows.length} 行数据，覆盖 0–300 秒；最高模拟测点温度为 ${Math.max(...rows.map(row => Number(row[4])))} °C。`;
  }
  return '';
}

module.exports = { prepareScenarioMaterial, isThermalSpecAttachment, materialReference };
