// Fresh-host startup failure for the launcher suite: one known stderr line, then exit.
process.stderr.write('KNOWN_STARTUP_FAILURE\n')
process.exit(1)
