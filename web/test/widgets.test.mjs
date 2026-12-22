import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildBadgeMarkdownSnippet,
  buildBadgeSvgUrl,
  buildWidgetEmbedUrl,
  buildWidgetIframeSnippet,
  buildWidgetReactSnippet,
  buildWidgetSolidSnippet,
  buildWidgetVueSnippet,
  buildWidgetWebComponentSnippet,
  contrastTextColor,
  formatCompactCount,
  sanitizeWidgetHex,
} from '../src/lib/widgets.ts';

test('sanitizeWidgetHex, contrastTextColor, and formatCompactCount handle edge cases safely', () => {
  assert.equal(sanitizeWidgetHex('#3B82F6'), '#3b82f6');
  assert.equal(sanitizeWidgetHex('10b981'), '#10b981');
  assert.equal(sanitizeWidgetHex('javascript:alert(1)'), '#10b981');
  assert.equal(contrastTextColor('#09090b'), '#ffffff');
  assert.equal(contrastTextColor('#fde047'), '#09090b');
  assert.equal(formatCompactCount(0), '0');
  assert.equal(formatCompactCount(980), '980');
  assert.equal(formatCompactCount(24_100), '24.1K');
  assert.equal(formatCompactCount(1_400_000), '1.4M');
});

test('builds embed URLs, SVG badge URLs, and copy-paste snippets accurately', () => {
  const origin = 'https://analytics.example.test/';
  const rtUrl = buildWidgetEmbedUrl(origin, 'realtime', 'wgt_demo123', {
    theme: 'dark',
    bg: 'transparent',
    color: '#3b82f6',
  });
  assert.equal(
    rtUrl,
    'https://analytics.example.test/widget/realtime?shareId=wgt_demo123&theme=dark&bg=transparent&color=%233b82f6',
  );

  const svgUrl = buildBadgeSvgUrl(origin, 'wgt_badge456', {
    style: 'flat',
    theme: 'auto',
    color: '#8b5cf6',
  });
  assert.equal(
    svgUrl,
    'https://analytics.example.test/v1/public/widgets/wgt_badge456/badge.svg?style=flat&theme=auto&color=%238b5cf6',
  );

  const iframe = buildWidgetIframeSnippet('counter', 'https://analytics.example.test/widget/counter?shareId=wgt_1', {
    counterStyle: 'minimal',
  });
  assert.ok(iframe.includes('height="28"'));
  assert.ok(iframe.includes('loading="lazy"'));

  const reactCode = buildWidgetReactSnippet('realtime', origin, 'wgt_demo123', {
    theme: 'auto',
    bg: 'transparent',
    color: '#3b82f6',
  });
  assert.ok(reactCode.includes("import { TrackdockRealtime } from '@trackdock/react'"));
  assert.ok(reactCode.includes('transparent'));
  assert.ok(reactCode.includes('accentColor="#3b82f6"'));

  const md = buildBadgeMarkdownSnippet(origin, 'wgt_badge456', { theme: 'auto' });
  assert.ok(md.startsWith('[![Analytics by Trackdock](https://analytics.example.test/v1/public/widgets/wgt_badge456/badge.svg?theme=auto)]'));

  const vueCode = buildWidgetVueSnippet('counter', origin, 'wgt_1', {
    theme: 'auto',
    style: 'minimal',
    label: 'online',
  });
  assert.ok(vueCode.includes("import { TrackdockCounter } from '@trackdock/vue'"));
  assert.ok(vueCode.includes('variant="minimal"'));

  const solidCode = buildWidgetSolidSnippet('badge', origin, 'wgt_2', { theme: 'dark' });
  assert.ok(solidCode.includes("import { TrackdockBadge } from '@trackdock/solid'"));

  const wcCode = buildWidgetWebComponentSnippet('realtime', origin, 'wgt_3', {
    theme: 'auto',
    bg: 'transparent',
    showBranding: false,
  });
  assert.ok(wcCode.includes('registerTrackdockWidgets'));
  assert.ok(wcCode.includes('<trackdock-realtime'));
  assert.ok(wcCode.includes('transparent'));
  assert.ok(wcCode.includes('show-branding="false"'));

  const noBrandUrl = buildWidgetEmbedUrl(origin, 'counter', 'wgt_4', { showBranding: false });
  assert.ok(noBrandUrl.includes('branding=false'));
});
