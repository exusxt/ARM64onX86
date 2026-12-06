/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/renderer/index.html', './src/renderer/src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        a64: {
          bg: 'var(--a64-bg)',
          panel: 'var(--a64-panel)',
          panel2: 'var(--a64-panel2)',
          deep: 'var(--a64-deep)',
          border: 'var(--a64-border)',
          borderlight: 'var(--a64-borderlight)',
          accent: 'var(--a64-accent)',
          accent2: 'var(--a64-accent2)',
          good: 'var(--a64-good)',
          warn: 'var(--a64-warn)',
          bad: 'var(--a64-bad)',
          muted: 'var(--a64-muted)',
          text: 'var(--a64-text)'
        }
      },
      fontFamily: {
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace']
      },
      boxShadow: {
        glow: 'var(--a64-glow)'
      }
    }
  },
  plugins: []
}
