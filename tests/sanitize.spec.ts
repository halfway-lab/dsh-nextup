import { describe, expect, it } from 'vitest'
import { hasCJK, redactSecrets, redactSecretsWithStatus, sanitizeSuggestion, shouldFilterSuggestion } from '../src/sanitize.ts'

describe('redactSecrets', () => {
  it('masks AWS, OpenAI, GitHub, Slack, JWT, and Stripe secret shapes', () => {
    // Secret-shaped fixtures are assembled at runtime so the source never
    // contains a literal credential pattern (GitHub secret scanning). The
    // template form is deliberate: it keeps the credential shape out of the
    // source text, which is exactly why the "unnecessary template" lint does
    // not apply here.
    /* oxlint-disable no-unnecessary-template-expression */
    const awsKey = `AKIA${'1234567890ABCDEF'}`
    const skToken = `sk-${'abcdefghijklmnopqrstuvwxyz1234567890'}`
    const ghp = `ghp_${'A'.repeat(40)}`
    const gho = `gho_${'A'.repeat(40)}`
    const xoxb = `xoxb-${'1234567890-abcdefghijkl'}`
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.')
    const stripe = `rk_live_${'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'}`
    /* oxlint-enable no-unnecessary-template-expression */
    expect(redactSecrets(`aws ${awsKey} end`)).toContain('<aws-access-key-id>')
    expect(redactSecrets(skToken)).toBe('<secret-token>')
    expect(redactSecrets(ghp)).toBe('<github-token>')
    expect(redactSecrets(gho)).toBe('<github-token>')
    expect(redactSecrets(`slack ${xoxb}`)).toContain('<slack-token>')
    expect(redactSecrets(jwt)).toBe('<jwt>')
    expect(redactSecrets(`stripe ${stripe}`)).toContain('<stripe-key>')
  })

  it('keeps a JWT without the eyJ prefix unmarked', () => {
    expect(redactSecrets('plain JWT text')).toBe('plain JWT text')
  })

  it('leaves ordinary prose untouched', () => {
    expect(redactSecrets('帮我写一个登录页面的验证码校验函数')).toBe('帮我写一个登录页面的验证码校验函数')
  })

  it('masks credential-like keys and Authorization values in bash/JSON text', () => {
    const cases: Array<[string, string]> = [
      ['TOKEN=abc123XYZ npm run deploy', 'abc123XYZ'],
      ['export API_SECRET=superSecretValue123', 'superSecretValue123'],
      ['DB_PASSWORD="my secret pass" python app.py', 'my secret pass'],
      ['mysql --password=hunter2pw -u root', 'hunter2pw'],
      ['curl --token cliToken456 https://example.test', 'cliToken456'],
      ['curl -H "Authorization: Bearer topSecretBearer456" https://example.test', 'topSecretBearer456'],
      ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
      ["echo '{\"client_secret\":\"s3cr3tJson\"}'", 's3cr3tJson'],
      ['https://user:urlPass777@example.test/path', 'urlPass777'],
      ['{"command":"echo \\"password\\":\\"escapedSecret888\\""}', 'escapedSecret888'],
    ]
    for (const [input, secret] of cases) {
      const out = redactSecrets(input)
      expect(out, input).not.toContain(secret)
      expect(out, input).toContain('<secret-token>')
    }
  })

  it('redacts multiline export blocks, quoted values, substitutions, and continuations without leaking values', () => {
    const input = [
      'export DB_PASSWORD="first part',
      'second part with spaces"',
      "export API_TOKEN='single quoted",
      "multiline token value'",
      'export CLIENT_SECRET=escaped\\ token\\ value',
      'export AUTH_TOKEN=$(cat "/path/with space/value")',
      'export SESSION_SECRET=continued\\',
      'lineValue',
      'export NEXT_SECRET=visible-after',
      'echo ready',
    ].join('\n')
    const leaked = [
      'first part', 'second part with spaces', 'single quoted', 'multiline token value',
      'escaped token value', 'path/with space/value', 'continued', 'lineValue',
    ]
    const out = redactSecrets(input)
    for (const secret of leaked) expect(out, secret).not.toContain(secret)
    expect(out).toContain('<secret-token>')
    expect(out).toContain('export DB_PASSWORD=<secret-token>')
    expect(out).toContain('export API_TOKEN=<secret-token>')
    expect(out).toContain('export NEXT_SECRET=<secret-token>')
    expect(out).toContain('echo ready')
  })

  it('flags unclosed credential quotes while closed blocks keep following text visible', () => {
    const closed = redactSecretsWithStatus('export DB_PASSWORD="closed secret"\necho ready')
    expect(closed.unclosedQuote).toBe(false)
    expect(closed.text).not.toContain('closed secret')
    expect(closed.text).toContain('export DB_PASSWORD=<secret-token>')
    expect(closed.text).toContain('echo ready')

    const open = redactSecretsWithStatus('export DB_PASSWORD="still open secret\necho ready')
    expect(open.unclosedQuote).toBe(true)
    expect(open.text).not.toContain('still open secret')
    expect(open.text).toContain('<secret-token>')
  })

  it('keeps benign mentions of token/secret/password untouched', () => {
    const benign = [
      'check the token budget for the completion',
      'plan the password reset flow',
      'this is the secret sauce of the design',
      'echo "tokenizer and secretary"',
    ]
    for (const text of benign) expect(redactSecrets(text)).toBe(text)
  })
})

describe('sanitizeSuggestion', () => {
  it('strips ANSI escape sequences and surrounding quotes', () => {
    expect(sanitizeSuggestion('\x1b[31m"继续修复登录页"\x1b[0m', 100).text).toBe('继续修复登录页')
  })

  it('strips code fences and collapses newlines to one line', () => {
    expect(sanitizeSuggestion('```text\n继续\n修复\n登录页\n```', 100).text).toBe('继续 修复 登录页')
  })

  it('collapses whitespace runs', () => {
    expect(sanitizeSuggestion('  继续   修复  登录页  ', 100).text).toBe('继续 修复 登录页')
  })

  it('truncates to the visible character cap and reports it', () => {
    const result = sanitizeSuggestion('abcdefgh', 3)
    expect(result).toEqual({ text: 'abc', truncated: true })
  })

  it('reports an in-budget suggestion as untruncated', () => {
    expect(sanitizeSuggestion('abc', 3)).toEqual({ text: 'abc', truncated: false })
  })

  it('drops control characters, the chip placeholder, and lone surrogates', () => {
    expect(sanitizeSuggestion('a\u0007b\u0000c\uFFFCd', 10).text).toBe('abcd')
    const broken = 'ok\uD800text'
    expect(sanitizeSuggestion(broken, 20).text).toBe('oktext')
  })

  it('returns an empty text when the output was entirely control', () => {
    expect(sanitizeSuggestion('\u001b[31m\u001b[0m', 10)).toEqual({ text: '', truncated: false })
  })
})

describe('hasCJK', () => {
  it('detects CJK ideographs and ignores other scripts', () => {
    expect(hasCJK('继续')).toBe(true)
    expect(hasCJK('mixed 中文 text')).toBe(true)
    expect(hasCJK('plain english')).toBe(false)
    expect(hasCJK('')).toBe(false)
  })

  it('also recognizes extension A and compatibility ideographs', () => {
    expect(hasCJK('\u3400')).toBe(true)
    expect(hasCJK('\uf900')).toBe(true)
  })
})

describe('shouldFilterSuggestion', () => {
  it('rejects empty output', () => {
    expect(shouldFilterSuggestion('')).toBe(true)
    expect(shouldFilterSuggestion('   ')).toBe(true)
  })

  it('rejects meta-text the model spells out instead of a suggestion', () => {
    for (const meta of [
      'done',
      'nothing found',
      'nothing to suggest right now',
      'no suggestion available',
      'no follow-up needed',
      'please stay silent',
      'no more tasks',
    ]) {
      expect(shouldFilterSuggestion(meta)).toBe(true)
    }
  })

  it('rejects meta wrapped in punctuation', () => {
    expect(shouldFilterSuggestion('(please hold)')).toBe(true)
    expect(shouldFilterSuggestion('[anything]')).toBe(true)
  })

  it('rejects error echo the model might pass through', () => {
    expect(shouldFilterSuggestion('api error: timeout')).toBe(true)
    expect(shouldFilterSuggestion('error: something broke')).toBe(true)
  })

  it('rejects over-long output and stray single words, keeping known commands', () => {
    expect(shouldFilterSuggestion('one two three four five six seven eight nine ten eleven twelve thirteen')).toBe(true)
    expect(shouldFilterSuggestion('refactor')).toBe(true)
    expect(shouldFilterSuggestion('ok')).toBe(false)
    expect(shouldFilterSuggestion('/skills')).toBe(false)
  })

  it('rejects a lone unknown CJK character but keeps known CJK commands', () => {
    expect(shouldFilterSuggestion('哈')).toBe(true)
    expect(shouldFilterSuggestion('好')).toBe(false)
    expect(shouldFilterSuggestion('继续')).toBe(false)
  })

  it('rejects long CJK suggestions by byte length', () => {
    expect(shouldFilterSuggestion('长'.repeat(40))).toBe(true)
    expect(shouldFilterSuggestion('继续修复登录页')).toBe(false)
  })

  it('rejects multi-sentence, formatted, evaluative, and assistant-voice output', () => {
    expect(shouldFilterSuggestion('Run the tests. Then commit')).toBe(true)
    expect(shouldFilterSuggestion('run *all* the tests')).toBe(true)
    expect(shouldFilterSuggestion('thanks for the help')).toBe(true)
    expect(shouldFilterSuggestion('不错，继续')).toBe(true)
    expect(shouldFilterSuggestion('grateful for your help')).toBe(false)
    expect(shouldFilterSuggestion("I'll take a look at it")).toBe(true)
    expect(shouldFilterSuggestion('我来检查一下')).toBe(true)
  })

  it('keeps a plausible single-sentence next prompt', () => {
    expect(shouldFilterSuggestion('run the tests')).toBe(false)
    expect(shouldFilterSuggestion('继续修复那个 bug 并补充单元测试')).toBe(false)
  })
})
