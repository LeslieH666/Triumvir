import { describe, expect, it } from 'vitest';
import { customScopeId, hasBrokenString, sanitizeCss, sanitizeHtml, scopeCss } from './sanitize';

const html = (s: string): string => {
  const d = document.createElement('div');
  d.appendChild(sanitizeHtml(s));
  return d.innerHTML;
};

describe('sanitizeHtml', () => {
  it('删除脚本与事件属性', () => {
    const out = html('<div onclick="x()" class="a"><script>alert(1)</script><b onmouseover="y">ok</b></div>');
    expect(out).toBe('<div class="a"><b>ok</b></div>');
  });

  it('删除 iframe / object / img / svg / style / link / form', () => {
    const out = html('<iframe src="x"></iframe><object></object><img src=x onerror=alert(1)><svg><script>1</script></svg><style>*{}</style><link rel=stylesheet href=x><form action=x><input></form>');
    expect(out).toBe('');
  });

  it('去掉 href / src 等资源属性，未知标签只保留内容', () => {
    expect(html('<a href="javascript:alert(1)">链接</a>')).toBe('链接');
    expect(html('<span data-x="1" data-spec-path="/pages/0" title="t">x</span>')).toBe('<span data-x="1" title="t">x</span>');
  });

  it('style 属性中的 url() 与 expression 被屏蔽', () => {
    expect(html('<div style="background:url(http://x/y.png)">a</div>')).not.toContain('url(');
  });

  it('input 只允许安全的 type', () => {
    expect(html('<input type="image" src="x">')).toBe('<input type="text">');
  });
});

describe('sanitizeCss / scopeCss', () => {
  it('屏蔽 @import、url()、转义绕过', () => {
    const out = sanitizeCss('@import "x.css"; a{background:u\\72l(x)} b{behavior:url(x.htc)}');
    expect(out).not.toMatch(/@import|url\(|behavior:/);
  });

  it('作用域限定在组件实例内，花括号不配平时整段丢弃', () => {
    expect(scopeCss('.a{color:red}', 'risk')).toContain('@scope ([data-custom-id="risk"])');
    expect(scopeCss('.a{color:red}} body{display:none', 'risk')).toBe('');
  });
});

describe('与共享净化规则（@shared/design/sanitize）一致，并在其之上更严格', () => {
  const tokens = {
    mode: 'dark',
    color: { bg: '#000000', surface: '#111111', surfaceAlt: '#222222', border: '#333333', text: '#eeeeee', textMuted: '#999999', primary: '#3d8bfd', primaryText: '#ffffff', accent: '#a37cf0', positive: '#22b573', negative: '#ef5350', warning: '#f2a93b' },
    font: { family: 'Inter', mono: 'Menlo', baseSize: 13, scale: 1.25, weightRegular: 400, weightBold: 600 },
    space: { unit: 4 },
    radius: { sm: 4, md: 8, lg: 12 },
    density: 'compact',
    shadow: 'subtle',
  } as const;
  const withTokens = (s: string): string => {
    const d = document.createElement('div');
    d.appendChild(sanitizeHtml(s, tokens as never));
    return d.innerHTML;
  };

  it('token 只在解析后的文本和安全属性里展开', () => {
    expect(withTokens('<span title="{{color.primary}}" style="color:{{color.primary}}">{{color.warning}}</span>')).toBe(
      '<span title="#3d8bfd" style="color:#3d8bfd">#f2a93b</span>',
    );
  });

  it('危险的 style 属性整条删除（旧规则是替换掉危险片段后保留）', () => {
    expect(html('<div style="color:red;background:url(x)">a</div>')).toBe('<div>a</div>');
  });

  it('不允许伪造作用域：data-custom-id 被删除', () => {
    expect(html('<div data-custom-id="other" data-k="1">a</div>')).toBe('<div data-k="1">a</div>');
  });

  it('xmp / plaintext 连同内容删除', () => {
    expect(html('<xmp><b>x</b></xmp>ok')).toBe('ok');
  });

  it('CSS 中 image()、反斜杠、尖括号都会让整段样式被丢弃', () => {
    expect(sanitizeCss('a{background:image(red)}')).toBe('');
    expect(sanitizeCss('a{content:"\\201C"}')).toBe('');
    expect(sanitizeCss('a{content:"<"}')).toBe('');
  });

  it('引号内换行（可借 bad-string 跳出 @scope）时整段丢弃——共享规则未拦截，运行时额外拒绝', () => {
    const breakout = '.a{content:"\n}} .victim{display:none} .b{content:"}';
    expect(scopeCss(breakout, 'x')).toBe('');
    expect(hasBrokenString('.a{content:"}"}')).toBe(false);
    expect(scopeCss('.a{content:"}"}', 'x')).toContain('@scope');
  });

  it('作用域 id 与共享的 customScopeId 一致', () => {
    expect(customScopeId('risk badge!<x>')).toBe('riskbadgex');
    expect(scopeCss('.a{color:{{color.primary}}}', 'risk badge', tokens as never)).toBe('@scope ([data-custom-id="riskbadge"]) {\n.a{color:#3d8bfd}\n}');
  });
});
