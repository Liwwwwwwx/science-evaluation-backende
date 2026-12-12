const MOE_QUESTION_MAX = 4000;

// 专项取决于题目所属的测评流程，普通单题也可以选择同一个服务。
function questionMaxLength(serviceKey, moe = false) {
  if (moe) return MOE_QUESTION_MAX;
  return serviceKey === 'synthesis' ? 200 : 500;
}

module.exports = { MOE_QUESTION_MAX, questionMaxLength };
