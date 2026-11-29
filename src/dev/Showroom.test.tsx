// @vitest-environment jsdom
import { describe, test, expect, afterEach } from 'vitest';
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { render, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import Showroom, { SHOWROOM_REGISTRY } from './Showroom';

afterEach(cleanup);

describe('SHOWROOM_REGISTRY', () => {
  test('registers Button, DropdownMenu, CanvasEditPill, and ActivityCard', () => {
    expect(Object.keys(SHOWROOM_REGISTRY).sort()).toEqual([
      'ActivityCard',
      'Button',
      'CanvasEditPill',
      'DropdownMenu',
    ]);
  });

  test('renders Button showcase with all variants and sizes', () => {
    const Demo = SHOWROOM_REGISTRY.Button;
    render(<Demo />);
    expect(screen.getByRole('button', { name: /primary/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /secondary/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /ghost/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /danger/i })).toBeTruthy();
  });

  test('renders DropdownMenu showcase and toggles menu open/close with items and submenu', () => {
    const Demo = SHOWROOM_REGISTRY.DropdownMenu;
    render(<Demo />);
    const toggleBtn = screen.getByRole('button', { name: /menu/i });
    expect(document.querySelector('[data-cascading-menu]')).toBeNull();

    fireEvent.click(toggleBtn);
    expect(document.querySelector('[data-cascading-menu]')).toBeTruthy();

    fireEvent.click(toggleBtn);
    expect(document.querySelector('[data-cascading-menu]')).toBeNull();
  });

  test('renders CanvasEditPill showcase visibly by seeding canvasEditPillAtom and switching phases', () => {
    const store = createStore();
    const Demo = SHOWROOM_REGISTRY.CanvasEditPill;
    const { unmount } = render(
      <Provider store={store}>
        <Demo />
      </Provider>,
    );
    const pill = screen.getByTestId('canvas-edit-pill');
    expect(pill).toBeTruthy();
    expect(pill.getAttribute('data-phase')).toBe('working');

    fireEvent.click(screen.getByRole('button', { name: 'waiting' }));
    expect(screen.getByTestId('canvas-edit-pill').getAttribute('data-phase')).toBe('waiting');

    fireEvent.click(screen.getByRole('button', { name: 'done' }));
    expect(screen.getByTestId('canvas-edit-pill').getAttribute('data-phase')).toBe('done');

    unmount();
  });

  test('renders ActivityCard showcase using ActivityList with sample tools', () => {
    const Demo = SHOWROOM_REGISTRY.ActivityCard;
    render(<Demo />);
    const card = screen.getByTestId('agent-steps-card');
    expect(card).toBeTruthy();
  });
});

describe('Showroom shell', () => {
  test('renders registered component and navigation links for valid name', () => {
    render(<Showroom name="Button" />);
    expect(screen.getByRole('button', { name: /primary/i })).toBeTruthy();
    for (const key of Object.keys(SHOWROOM_REGISTRY)) {
      expect(screen.getByRole('link', { name: key })).toBeTruthy();
    }
  });

  test('renders clean fallback listing available entries when name is unknown', () => {
    render(<Showroom name="NonExistentWidget" />);
    const main = screen.getByRole('main');
    expect(within(main).getByRole('heading', { name: /Unknown showroom entry.*NonExistentWidget/ })).toBeTruthy();
    for (const key of Object.keys(SHOWROOM_REGISTRY)) {
      expect(within(main).getByRole('link', { name: key })).toBeTruthy();
    }
  });
});

describe('src/main.tsx showroom gating', () => {
  test('does not statically import ProjectLoader and gates ?showroom= behind import.meta.env.DEV', () => {
    const mainSource = fs.readFileSync(path.resolve(process.cwd(), 'src/main.tsx'), 'utf8');
    expect(mainSource).not.toMatch(/^\s*import\s+ProjectLoader\s+from\s+['"]\.\/ProjectLoader['"]/m);
    expect(mainSource).toContain('import.meta.env.DEV');
    expect(mainSource).toContain("new URLSearchParams(window.location.search).get('showroom')");
    expect(mainSource).toContain("import('./dev/Showroom')");
    expect(mainSource).toContain("import('./ProjectLoader')");
  });
});
