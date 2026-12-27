import React from 'react';
import { useProjectStore } from '../store/project';
import { useActiveLocale, useTranslation } from '../lib/localization';
import { resolveMessageLocale } from '../../shared/localization/localization';
import { MESSAGES, type MessageKey } from '../../shared/localization/messages';

export function WelcomeScreen() {
  const { createNew, openExisting } = useProjectStore();
  const t = useTranslation();
  const activeLocale = useActiveLocale();
  // lang metadata follows the catalog that actually supplied each string,
  // so English fallback copy is not announced as the active locale.
  const messageLang = (key: MessageKey) => resolveMessageLocale(MESSAGES, activeLocale, key);
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col items-center justify-center bg-surface-0">
      <div className="flex flex-col items-center gap-8">
        {/* Logo area */}
        <div className="flex flex-col items-center gap-2">
          <h1 className="text-3xl font-light tracking-tight text-text-primary">
            Palmier Pro
          </h1>
          <p
            lang={messageLang('AI-native video editor for Windows')}
            className="text-sm text-text-muted"
          >
            {t('AI-native video editor for Windows')}
          </p>
        </div>

        {/* Actions */}
        <div className="flex flex-col gap-3 w-64">
          <button
            data-new-project
            onClick={createNew}
            lang={messageLang('New Project')}
            className="flex items-center justify-center gap-2 rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-surface-0 transition hover:bg-accent-hover"
          >
            {t('New Project')}
          </button>
          <button
            onClick={() => {
              void openExisting().catch((err: unknown) => console.error('Open project failed:', err));
            }}
            lang={messageLang('Open Project')}
            className="flex items-center justify-center gap-2 rounded-md border border-surface-4 bg-surface-2 px-4 py-2.5 text-sm font-medium text-text-primary transition hover:bg-surface-3"
          >
            {t('Open Project')}
          </button>
        </div>

        {/* Recent projects (Phase 1+) */}
        <div className="mt-4 text-center">
          <p
            lang={messageLang('Recent projects will appear here')}
            className="text-2xs text-text-muted"
          >
            {t('Recent projects will appear here')}
          </p>
        </div>

        {/* Attribution */}
        <p className="mt-8 text-2xs text-text-muted">
          <span lang={messageLang('A derivative of')}>{t('A derivative of')}</span>{' '}
          <span className="text-text-secondary">Palmier Pro</span>{' '}
          <span lang={messageLang('by Palmier, Inc. (GPL-3.0)')}>{t('by Palmier, Inc. (GPL-3.0)')}</span>
        </p>
      </div>
    </div>
  );
}
