import { describe, expect, it, vi } from 'vitest';
import {
  MoodleAjaxBlockedError,
  MoodleAjaxClient,
  extractSesskey,
} from '../../src/core/moodleAjax';
import {
  SyncAuthError,
  disambiguateFetchError,
  inspectMoodleHtmlResponse,
  preflightMoodleSession,
} from '../../src/core/sessionDetector';

describe('sessionDetector & moodleAjax', () => {
  it('detects opaqueredirect on manual preflight as NEEDS_LOGIN', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      type: 'opaqueredirect',
      status: 0,
      url: '',
      headers: new Headers(),
      text: async () => '',
    } as unknown as Response);

    const res = await preflightMoodleSession(mockFetch as unknown as typeof fetch);
    expect(res.status).toBe('NEEDS_LOGIN');
  });

  it('detects Cloudflare challenge via cf-mitigated header and Turnstile HTML', () => {
    const resp = new Response('<html><title>Just a moment...</title><div class="cf-turnstile"></div></html>', {
      status: 403,
      headers: { 'cf-mitigated': 'challenge' },
    });
    const res = inspectMoodleHtmlResponse(
      resp,
      '<html><title>Just a moment...</title><div class="cf-turnstile"></div></html>'
    );
    expect(res.status).toBe('NEEDS_VERIFICATION');
  });

  it('classifies locked/restricted Moodle activities cleanly without halting sync', () => {
    const html = '<div class="availabilityinfo">Not available unless: You complete Quiz 1</div>';
    const resp = new Response(html, { status: 200 });
    Object.defineProperty(resp, 'url', { value: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=123' });
    const res = inspectMoodleHtmlResponse(resp, html);
    expect(res.status).toBe('LOCKED_ACTIVITY');
  });

  it('disambiguates catch-path TypeError into EXTERNAL_REDIRECT when Moodle session is healthy', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('<html><body>My courses "sesskey":"abc123"</body></html>', { status: 200 })
    );
    const res = await disambiguateFetchError(
      'https://moodle.ucl.ac.uk/mod/url/view.php?id=999',
      mockFetch as unknown as typeof fetch
    );
    expect(res.status).toBe('EXTERNAL_REDIRECT');
  });

  it('disambiguates catch-path TypeError into NEEDS_LOGIN when preflight returns opaqueredirect', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      type: 'opaqueredirect',
      status: 0,
      headers: new Headers(),
      text: async () => '',
    } as unknown as Response);
    const res = await disambiguateFetchError(
      'https://moodle.ucl.ac.uk/mod/resource/view.php?id=999&redirect=1',
      mockFetch as unknown as typeof fetch
    );
    expect(res.status).toBe('NEEDS_LOGIN');
  });

  it('extracts sesskey from Moodle M.cfg JSON and retries once on invalidsesskey', async () => {
    expect(extractSesskey('M.cfg = {"wwwroot":"https://moodle.ucl.ac.uk","sesskey":"Sk99_Abc"};')).toBe(
      'Sk99_Abc'
    );

    const mockFetch = vi
      .fn()
      // 1st AJAX call returns invalidsesskey inside HTTP 200 JSON envelope
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ error: true, exception: { errorcode: 'invalidsesskey' } }]), {
          status: 200,
        })
      )
      // Preflight GET fetches fresh sesskey
      .mockResolvedValueOnce(
        new Response('<html>"sesskey":"FRESH_KEY"</html>', { status: 200 })
      )
      // 2nd AJAX call succeeds
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ error: false, data: { ok: true } }]), { status: 200 })
      );

    const ajax = new MoodleAjaxClient({
      fetchImpl: mockFetch as unknown as typeof fetch,
      initialSesskey: 'STALE_KEY',
    });
    const data = await ajax.call<{ ok: boolean }>('core_test', {});
    expect(data).toEqual({ ok: true });
    expect(ajax.getSesskey()).toBe('FRESH_KEY');
  });

  it('throws SyncAuthError on servicerequireslogin and MoodleAjaxBlockedError on HTTP 403 WAF block', async () => {
    const loginFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([{ error: true, exception: { errorcode: 'servicerequireslogin' } }]), {
        status: 200,
      })
    );
    const ajax1 = new MoodleAjaxClient({
      fetchImpl: loginFetch as unknown as typeof fetch,
      initialSesskey: 'S1',
    });
    await expect(ajax1.call('core_test', {})).rejects.toBeInstanceOf(SyncAuthError);

    const wafFetch = vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 }));
    const ajax2 = new MoodleAjaxClient({
      fetchImpl: wafFetch as unknown as typeof fetch,
      initialSesskey: 'S2',
    });
    await expect(ajax2.call('core_test', {})).rejects.toBeInstanceOf(MoodleAjaxBlockedError);
    expect(ajax2.isAjaxBlocked()).toBe(true);
  });
});
