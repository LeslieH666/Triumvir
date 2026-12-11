import { stripVTControlCharacters } from 'node:util';

export class CodexDesignError extends Error {
  constructor(message: string, diagnostics: string[] = []) {
    const lines = diagnostics.flatMap((value) => stripVTControlCharacters(value)
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
      .replace(/\b(?:sk|sess)-[\w-]+\b/gi, '[凭据]')
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[凭据]')
      .replace(/((?:authorization|[\w-]*(?:api[_-]?key|token|secret|password))["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:bearer\s+)?[^\s,;}]+)/gi, '$1[凭据]')
      .replace(/(?:[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]|\/(?:Users|home|private|var|tmp)\/)[^\r\n"'<>:]+/gi, '[本机路径]')
      .split(/\r?\n/).map((line) => line.replace(/[\x00-\x1f\x7f]/g, ' ').trim())
      .filter((line) => line && !/^(?:Usage:|For more information|\x60\x60\x60)/i.test(line)));
    const detail = [...new Set(lines)].slice(0, 3).join(' · ').slice(0, 500);
    super(detail ? `${message}（${detail}）` : message);
  }
}
