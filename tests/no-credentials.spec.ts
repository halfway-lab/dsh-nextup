import { describe, expect, it } from 'vitest'
import { findCredentialFindings } from '../scripts/check-no-credentials.mjs'

function labels(text: string): string[] {
  return findCredentialFindings(text).map(finding => finding.label)
}

describe('credential scanner', () => {
  it('flags high-confidence provider token shapes', () => {
    expect(labels('token=' + 'ghp_' + 'A'.repeat(40))).toContain('GitHub token')
    expect(labels('key ' + 'sk-' + 'b'.repeat(24))).toContain('OpenAI-style secret key')
    expect(labels('AKIA' + '1234567890ABCDEF')).toContain('AWS access key id')
    expect(labels('xoxb-' + '1234567890-abcdefghijkl')).toContain('Slack token')
  })

  it('flags literal environment assignments but not runtime lookups or placeholders', () => {
    const ghTokenName = 'GH_TOKEN'
    const apiKeyName = 'DEEPSEEK_API_KEY'
    expect(labels(ghTokenName + '=' + 'c'.repeat(24))).toContain('literal environment credential')
    expect(labels(apiKeyName + '="' + 'd'.repeat(24) + '"')).toContain('literal environment credential')
    expect(findCredentialFindings('const token = process.env.GH_TOKEN')).toEqual([])
    expect(findCredentialFindings('env: DEEPSEEK_API_KEY: $' + '{{ secrets.DEEPSEEK_API_KEY }}')).toEqual([])
    expect(findCredentialFindings('GH_TOKEN=<secret-token>')).toEqual([])
    expect(findCredentialFindings('token budget and password reset flow')).toEqual([])
  })
})
