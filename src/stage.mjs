/**
 * Stage inference from task text and recent tool evidence.
 *
 * A stage is a claim about what the next request has to accomplish, not a
 * claim about the whole task. When evidence is thin the answer is `unknown`,
 * and the policy keeps the current model rather than paying a switch for a
 * guess.
 */

export const STAGES = Object.freeze(['locate', 'local_edit', 'design', 'terminal_diag', 'verify', 'unknown']);

// Environment/build failures. These deliberately require an error-ish word
// nearby: "build a service" is design work, "build fails: undefined symbol" is
// terminal diagnosis.
const TERMINAL_TEXT = new RegExp([
  '(?:环境|依赖|安装|编译|链接|动态库|容器|镜像|解释器|工具链).{0,16}(?:错误|失败|问题|冲突|缺失|找不到|不一致|加载|报错|崩溃)',
  '(?:错误|失败|问题|冲突|缺失|找不到|不一致|加载|报错|崩溃).{0,16}(?:环境|依赖|安装|编译|链接|动态库|容器|镜像|解释器|工具链)',
  '(?:依赖|版本).{0,8}(?:冲突|不兼容|缺失)',
  '\\b(?:dependency|environment|build|compile|linker|toolchain|shared library|import|module)\\b.{0,24}\\b(?:error|fail(?:s|ed|ure)?|missing|conflict|undefined|cannot|unable|not found)\\b',
  '\\b(?:error|fail(?:s|ed|ure)?|missing|conflict|undefined|cannot|unable|not found)\\b.{0,24}\\b(?:dependency|environment|build|compile|linker|toolchain|shared library|import|module)\\b',
  '\\b(?:ModuleNotFoundError|ImportError|OSError|undefined symbol|GLIBC|libstdc\\+\\+|No such file or directory|command not found)\\b',
  '(?:找不到|未安装|没有安装).{0,8}(?:库|包|命令|模块|依赖)',
].join('|'), 'i');

// Cross-file design, interface work, and from-scratch implementation.
const DESIGN_TEXT = new RegExp([
  '(?:架构|设计|方案|重构|跨文件|跨模块|模块拆分|接口|抽象|从零|搭建|训练管线|评测管线|流水线|依赖关系|字段语义|统一字段)',
  '(?:多个|三个|若干).{0,6}(?:模块|文件|组件).{0,10}(?:统一|协调|改造|调整|设计)',
  '\\b(?:architecture|design|refactor|cross[- ]file|cross[- ]module|interface|from scratch|system design|pipeline|abstraction)\\b',
].join('|'), 'i');

const VERIFY_TEXT = /(?:回归|测试|验证|验收|检查|跑通|复现|regression|verify|validation|acceptance|test suite|run the tests)/i;
const LOCATE_TEXT = /(?:定位|排查|查找|阅读|分析代码|代码在哪|哪里出问题|根因|locate|investigate|find (?:the )?(?:file|code|root cause)|trace)/i;
const EDIT_TEXT = /(?:修改|修复|补丁|调整|改一下|fix|patch|edit|update the code)/i;

function clampConfidence(value) {
  return Math.max(0, Math.min(1, value));
}

function result(stage, confidence, reasons, signals = {}) {
  return { stage, confidence: clampConfidence(confidence), reasons, signals };
}

/**
 * @param {object} input
 * @param {string} input.text          selected task text
 * @param {boolean} input.interactive  only streaming agent turns are stageful
 * @param {object} [input.stats]       analyzeProgress() output (cumulative)
 * @param {object} [input.recovery]    analyzeRecoveryWindow() output (recent)
 * @param {string} [input.previous]    last stage, for insufficient-evidence stability
 */
export function inferStage({ text = '', interactive = false, stats = null, recovery = null, previous = null } = {}) {
  if (!interactive) {
    return result('unknown', 0, ['non-interactive request: no stage evidence'], { interactive: false });
  }
  const recent = recovery || {};
  const cumulative = stats || {};
  const toolCalls = recent.toolCalls ?? cumulative.toolCalls ?? 0;
  const readOnlyCalls = recent.readOnlyCalls ?? cumulative.readOnlyCalls ?? 0;
  const mutatingCalls = recent.mutatingCalls ?? cumulative.mutatingCalls ?? 0;
  const verificationCalls = recent.verificationCalls ?? cumulative.verificationCalls ?? 0;
  const failedVerifications = recent.failedVerifications ?? cumulative.failedVerifications ?? 0;
  const repeatedErrors = recent.repeatedErrorGroups ?? cumulative.repeatedErrorGroups ?? 0;
  const successfulVerifications = recent.successfulVerifications ?? 0;
  const lastToolKind = recent.lastToolKind ?? null;
  // If the most recent tool action is known, it describes "what happens next"
  // better than any verification that merely occurred earlier in the window.
  const verifyingNow = lastToolKind ? lastToolKind === 'verification' : verificationCalls > 0;
  const signals = {
    toolCalls, readOnlyCalls, mutatingCalls, verificationCalls, failedVerifications,
    repeatedErrors, successfulVerifications, lastToolKind,
  };
  const terminalText = TERMINAL_TEXT.test(text);
  const designText = DESIGN_TEXT.test(text);
  const verifyText = VERIFY_TEXT.test(text);
  const locateText = LOCATE_TEXT.test(text);
  const editText = EDIT_TEXT.test(text);
  const texts = { terminalText, designText, verifyText, locateText, editText };

  // A failing environment/build check dominates the recent window. Requiring
  // failing verification or repeated tool errors keeps "design a build
  // pipeline" out of this branch and avoids treating stale task text as a
  // current blocker. A completed clean verification is the exit: the blocker
  // was just checked successfully, so the next request is execution work.
  if (terminalText && (failedVerifications > 0 || repeatedErrors > 0)) {
    return result('terminal_diag', 0.9, ['terminal/environment failure text with failing tool evidence'], { ...signals, ...texts });
  }
  if (verifyingNow && failedVerifications === 0 && (!terminalText || successfulVerifications > 0)) {
    return result('verify', 0.8, ['the most recent tool action was verification without a failure'], { ...signals, ...texts });
  }
  if (terminalText) {
    return result('terminal_diag', 0.75, ['terminal/environment failure text'], { ...signals, ...texts });
  }
  if (designText && mutatingCalls === 0) {
    return result('design', 0.8, ['design/architecture text before implementation'], { ...signals, ...texts });
  }
  if (designText && verificationCalls === 0) {
    return result('design', 0.72, ['design text with implementation activity'], { ...signals, ...texts });
  }
  if (verificationCalls > 0 && failedVerifications > 0) {
    return result('local_edit', 0.7, ['failing verification calls for a concrete edit'], { ...signals, ...texts });
  }
  if (mutatingCalls > 0) {
    return result('local_edit', editText ? 0.7 : 0.62, ['recent mutating tool calls'], { ...signals, ...texts });
  }
  if (lastToolKind === 'read' || readOnlyCalls > 0 || toolCalls > 0) {
    return result('locate', locateText ? 0.72 : 0.6, ['recent read-only exploration'], { ...signals, ...texts });
  }
  if (locateText) return result('locate', 0.62, ['locate/investigate text'], { ...signals, ...texts });
  if (editText) return result('local_edit', 0.55, ['edit text without tool evidence'], { ...signals, ...texts });
  if (verifyText) return result('verify', 0.5, ['verification text without tool evidence'], { ...signals, ...texts });

  // No new evidence: keep a previously established stage instead of flapping
  // back to unknown on an ordinary follow-up.
  if (previous && previous !== 'unknown') {
    return result(previous, 0.45, ['no new stage evidence; retaining previous stage'], { ...signals, ...texts });
  }
  return result('unknown', 0, ['no stage evidence'], { ...signals, ...texts });
}
