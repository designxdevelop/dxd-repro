import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { linuxDataRoot } from '../../shared/linux.ts'
import { screenChoices, usesPortal } from '../src/platform.ts'

test('Wayland uses the desktop portal across compositors, respecting explicit X11 sessions', () => {
  const wayland = { WAYLAND_DISPLAY: 'wayland-1', XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' }
  for (const desktop of ['Hyprland', 'KDE', 'GNOME', 'sway']) {
    assert.ok(usesPortal({ ...wayland, XDG_CURRENT_DESKTOP: desktop }, ''))
  }
  assert.ok(usesPortal({ WAYLAND_DISPLAY: 'wayland-0' }, 'wayland'))
  assert.equal(usesPortal(wayland, 'x11'), false)
  assert.equal(usesPortal({ ...wayland, XDG_SESSION_TYPE: 'x11' }, ''), false)
  assert.equal(usesPortal({ DISPLAY: ':0' }, ''), false)
  assert.equal(usesPortal({ XDG_SESSION_TYPE: 'wayland' }, ''), false)
})

test('desktop chooser preserves window IDs and sources with missing thumbnails', () => {
  const empty = { isEmpty: () => true, toDataURL: () => assert.fail('no thumbnail') }
  const sources = [
    { id: 'window:1:0', name: 'Repro', thumbnail: empty },
    { id: 'window:2:0', name: 'Cart', thumbnail: empty },
    { id: 'screen:0:0', name: 'Display', thumbnail: { isEmpty: () => false, toDataURL: () => 'preview' } },
  ]
  assert.deepEqual(screenChoices(sources, true), [
    { id: 'window:2:0', name: 'Cart', kind: 'window', thumbnail: '' },
    { id: 'screen:0:0', name: 'Display', kind: 'screen', thumbnail: 'preview' },
  ])
  assert.equal(screenChoices(sources, false)[1].thumbnail, '')
})

test('Linux library data stays outside the application directory after upgrades', () => {
  const home = '/home/user'
  assert.equal(linuxDataRoot({}, home), join(home, '.local/share/repro'))
  assert.equal(linuxDataRoot({ XDG_DATA_HOME: 'relative' }, home), join(home, '.local/share/repro'))
  assert.equal(linuxDataRoot({ XDG_DATA_HOME: '/tmp/My data' }, home), join('/tmp/My data', 'repro'))
})
