import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../i18n';

const { report, at } = vi.hoisted(() => ({
  report: vi.fn(),
  at: { pathname: '/nowhere' },
}));
vi.mock('@tanstack/react-router', async () => ({
  ...(await import('../test-router-mock')).routerMock(),
  useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
    select({ location: at }),
}));
vi.mock('@/lib/integration-signal', async (original) => ({
  ...(await original<object>()),
  reportIntegrationIssue: report,
}));

import { NotFound } from './NotFound';

describe('NotFound', () => {
  it('explains the address is wrong and offers the home page', () => {
    render(<NotFound />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      /not found/i,
    );
    expect(screen.getByRole('link', { name: /home page/i })).toHaveAttribute(
      'href',
      '/',
    );
  });

  describe('what is reported', () => {
    beforeEach(() => report.mockClear());

    it.each(['/docs/old-page', '/docs/cost$estimate'])(
      'is an address that somebody was sent to: %s',
      (pathname) => {
        at.pathname = pathname;
        render(<NotFound />);
        expect(report).toHaveBeenCalledWith('route_not_found', {
          path: 'docs',
        });
      },
    );

    it.each(['/docs/$', '/revoke/$username', '/sign/%24'])(
      'is not a pattern that a crawler found in our script: %s',
      (pathname) => {
        at.pathname = pathname;
        render(<NotFound />);
        expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
        expect(report).not.toHaveBeenCalled();
      },
    );
  });
});
