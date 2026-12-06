import { describe, expect, it } from 'vitest'
import { folderBasename, localFileUrl, shortHome } from './filePath'

describe('home folder labels', () => {
  it.each([
    ['/Users/tester', '~'],
    ['/Users/tester/work/', '~/work/'],
    ['/Users/tester/a\\b', '~/a\\b'],
    ['/home/tester', '~'],
    ['/home/tester/work/', '~/work/'],
    ['/home/testersson/repo', '~/repo'],
    ['C:\\Users\\Test User', '~'],
    ['d:/Users/tester/work', '~/work'],
    ['E:\\users/tester\\My Work/', '~\\My Work/']
  ])('shortens the home in %s', (path, expected) => {
    expect(shortHome(path)).toBe(expected)
  })

  it.each([
    '/Users/',
    '/users/tester/work',
    '/srv/Users/tester/repo',
    '/home/',
    '/Home/tester/work',
    '/srv/home/tester/work',
    '/homes/tester/work',
    '/opt/work/repo',
    '/var/tmp',
    '/tmp/work',
    'C:/Users/',
    'C:/Userspace/tester',
    'C:/work/Users/tester',
    '\\\\server\\Users\\tester'
  ])('preserves %s outside a home prefix', (path) => expect(shortHome(path)).toBe(path))
})

describe('local canvas file URLs', () => {
  it.each([
    ['/work/naïve #5%.png', 'file:///work/na%C3%AFve%20%235%25.png'],
    ['/work/a\\b.png', 'file:///work/a%5Cb.png'],
    ['C:\\Work\\a #5%.png', 'file:///C:/Work/a%20%235%25.png'],
    ['d:/some work/a?.png', 'file:///d:/some%20work/a%3F.png'],
    ['C:\\', 'file:///C:/'],
    ['\\\\server\\share\\a b.png', 'file://server/share/a%20b.png']
  ])('encodes %s as a file URL', (path, expected) => {
    expect(localFileUrl(path)).toBe(expected)
  })
})

it.each(['/work/One/', 'C:\\Work\\One\\', 'C:/Work\\One'])('extracts the displayed folder from %s', (path) => {
  expect(folderBasename(path)).toBe('One')
})
