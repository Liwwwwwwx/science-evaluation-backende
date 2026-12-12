class TeamServiceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

class ComparisonCreationDisabled extends TeamServiceError {
  constructor() {
    super(410, 'COMPARISON_DISABLED', '新建对比测评已停用，历史对比仍可查看');
  }
}

module.exports = { TeamServiceError, ComparisonCreationDisabled };
