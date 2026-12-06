import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, openSync, closeSync, readFileSync, writeFileSync, existsSync, symlinkSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { killTestHost, removeHostTestDirectory } from './fixtures/teardown'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer, type AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { buildTestHost } from './fixtures/buildTestHost'
import { expect, it } from 'vitest'
import { SessionClient } from './client'
import { HOST_STATE_FILE, type HostState } from './launcher'

const run = promisify(execFile)
// Exercise the real Chromium listener and redirected OS file. This tiny Electron fixture
// uses a disposable profile and an OS-assigned port, independent of the desktop app.
it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
  process.platform === 'win32'
    ? 'releases the dead Electron parent’s port and log while its session survives'
    : 'loads the Temp fixture in desktop Electron and keeps its pane after the parent exits',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-handles-'))
    const profile = join(dir, 'profile')
    const appLog = join(dir, 'app.log')
    let parent: ChildProcess | undefined
    let parentExit: Promise<unknown> | undefined
    let client: SessionClient | undefined
    let hostPid: number | undefined
    let panePid: number | undefined
    async function handles(port: number): Promise<{ portListening: boolean; logOpensExclusively: boolean }> {
      const { stdout } = await run(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `
        $ErrorActionPreference = 'Stop'
        $endpoints = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        $listening = $endpoints.Port -contains [int]$env:MC_TEST_PORT
        $exclusive = $true
        try { [IO.File]::Open($env:MC_TEST_APP_LOG, 'Open', 'ReadWrite', 'None').Dispose() }
        catch [IO.IOException] { $exclusive = $false }
        @{portListening=$listening; logOpensExclusively=$exclusive} | ConvertTo-Json -Compress
      `
        ],
        {
          env: { ...process.env, MC_TEST_APP_LOG: appLog, MC_TEST_PORT: String(port) },
          windowsHide: true,
          timeout: 5000
        }
      )
      return JSON.parse(stdout)
    }
    try {
      // Desktop Electron restricts global module search paths. Give every bundle
      // normal local lookup from Temp, including packages with native bindings.
      symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'junction')
      const bundle = {
        bundle: true,
        platform: 'node' as const,
        format: 'cjs' as const,
        packages: 'external' as const,
        tsconfig: 'tsconfig.node.json'
      }
      await buildTestHost(join(dir, 'host.cjs'))
      await build({ ...bundle, entryPoints: ['src/main/sessionhost/launcher.ts'], outfile: join(dir, 'launcher.cjs') })
      const reservation = createServer()
      reservation.listen(0, '127.0.0.1')
      await once(reservation, 'listening')
      const port = (reservation.address() as AddressInfo).port
      await new Promise<void>((done) => reservation.close(() => done()))
      const fixture = join(dir, 'fixture.cjs')
      writeFileSync(
        fixture,
        `
      const {app} = require('electron')
      const {join} = require('node:path')
      app.whenReady().then(async () => {
        const {client} = await require('./launcher.cjs').findOrStartHost({userDataDir:__dirname,entryPath:join(__dirname,'host.cjs')})
        const pane = await client.request({op:'create',name:'survivor',cols:80,rows:10,launch:{
          file:process.env.MC_TEST_NODE,args:['-e',"console.log(process.env.MC_TEST_MARKER);setInterval(()=>{},60000)"],
          cwd:__dirname,env:{},unsetEnv:[]}})
        const fs = require('node:fs')
        fs.writeFileSync(join(__dirname,'pane.pid'), JSON.stringify(pane.pid))
        fs.renameSync(join(__dirname,'pane.pid'), join(__dirname,'ready'))
      }).catch(e=>{console.error(e);app.exit(1)})
    `
      )
      const env = {
        ...process.env,
        NODE_PATH: resolve('node_modules'),
        MC_TEST_NODE: process.execPath,
        MC_TEST_MARKER: 'HANDLE_TEST_OK'
      }
      delete (env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE
      const fd = openSync(appLog, 'wx')
      try {
        const electron = createRequire(import.meta.url)('electron') as string
        parent = spawn(electron, ['--user-data-dir=' + profile, '--remote-debugging-port=' + port, fixture], {
          cwd: dir,
          env,
          stdio: ['ignore', fd, fd],
          windowsHide: true
        })
        parentExit = once(parent, 'exit')
      } finally {
        closeSync(fd)
      }
      const ready = join(dir, 'ready')
      const deadline = Date.now() + 25000
      while (!existsSync(ready)) {
        if (parent.exitCode !== null || parent.signalCode !== null || Date.now() >= deadline) {
          throw new Error(
            `Electron fixture failed to start (exit ${parent.exitCode}, signal ${parent.signalCode}):\n${readFileSync(appLog, 'utf8')}`
          )
        }
        await delay(25)
      }
      panePid = JSON.parse(readFileSync(ready, 'utf8')) ?? undefined
      const state: HostState = JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))
      hostPid = state.pid
      client = await SessionClient.connect(state.socket, readFileSync(state.tokenFile, 'utf8').trim())
      if (process.platform === 'win32')
        expect(await handles(port)).toEqual({ portListening: true, logOpensExclusively: false })
      parent.kill('SIGKILL')
      await parentExit
      if (process.platform === 'win32')
        await expect
          .poll(() => handles(port), { timeout: 6000 })
          .toEqual({ portListening: false, logOpensExclusively: true })
      expect(await client.request({ op: 'census' })).toMatchObject([{ name: 'survivor', dead: false }])
      await expect
        .poll(() => client!.request({ op: 'capture', name: 'survivor', history: 0 }), { timeout: 5000 })
        .toContain('HANDLE_TEST_OK')
    } finally {
      try {
        if (parent?.pid && parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL')
        await parentExit
        if (!hostPid && existsSync(join(dir, HOST_STATE_FILE)))
          hostPid = JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8')).pid
        if (client) await client.request({ op: 'shutdown' }).catch(() => {})
      } finally {
        client?.close()
        if (hostPid) killTestHost(hostPid)
        await removeHostTestDirectory(
          dir,
          [parent?.pid, hostPid, panePid].filter((pid): pid is number => !!pid)
        )
      }
    }
  },
  45000
)
