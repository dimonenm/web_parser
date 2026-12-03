import { Browser, Page } from 'puppeteer'
import * as path from 'path'
import * as fs from 'fs'
import { IPost } from './instagram.interfaces'

// Скриншот
export async function makeScreenshot(
  page: Page,
  fileName: string,
): Promise<void> {
  const outputPath = path.join(process.cwd(), 'uploads', `${fileName}.jpeg`)
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  await page.screenshot({ path: outputPath, fullPage: true })
}

// Получить HTML
export async function makeHTMLFile(
  page: Page,
  fileName: string,
): Promise<void> {
  const outputPath = path.join(process.cwd(), 'uploads', `${fileName}.html`)
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  const html = await page.content()
  fs.writeFileSync(outputPath, html, 'utf-8')
}

export async function setAuthCookies(browser: Browser) {
  const ds_user_id: string = process.env.ds_user_id ?? ''
  const ig_did: string = process.env.ig_did ?? ''
  const mid: string = process.env.mid ?? ''
  const datr: string = process.env.datr ?? ''
  const csrftoken: string = process.env.csrftoken ?? ''
  const sessionid: string = process.env.sessionid ?? ''
  const rur: string = process.env.rur ?? ''

  await browser.setCookie(
    { name: 'ds_user_id', value: ds_user_id, domain: '.instagram.com', path: '/' },
    { name: 'ig_did', value: ig_did, domain: '.instagram.com', path: '/' },
    { name: 'mid', value: mid, domain: '.instagram.com', path: '/' },
    { name: 'datr', value: datr, domain: '.instagram.com', path: '/' },
    { name: 'ps_l', value: '1', domain: '.instagram.com', path: '/' },
    { name: 'ps_n', value: '1', domain: '.instagram.com', path: '/' },
    { name: 'csrftoken', value: csrftoken, domain: '.instagram.com', path: '/' },
    { name: 'sessionid', value: sessionid, domain: '.instagram.com', path: '/' },
    { name: 'wd', value: '1920x1080', domain: '.instagram.com', path: '/' },
    { name: 'rur', value: rur, domain: '.instagram.com', path: '/' },
  )
}

export function readJsonData(fileName: string): IPost[] {
  const fullPath = path.join(process.cwd(), `uploads/${fileName}.json`)
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Файл не найден: ${fullPath}`)
  }
  const rawData = fs.readFileSync(fullPath, 'utf-8')
  return JSON.parse(rawData)
}

export function saveJsonFile<T>(
  mainDir: string,
  fileName: string,
  fileData: T[],
) {
  const filePath = path.join(mainDir, `${fileName}.json`)
  try {
    fs.mkdirSync(mainDir, { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(fileData), 'utf-8')
  } catch (error) {
    console.log(`Ошибка записи файла ${filePath}:`)
    console.log('error: ', error)
  }
}

export async function deley(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

// Форматирование длительности: 850 -> "850 мс", 3400 -> "3.400 с", 65000 -> "1 мин 5 с"
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} мс`

  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) {
    return `${seconds}.${String(ms % 1000).padStart(3, '0')} с`
  }

  const minutes = Math.floor(seconds / 60)
  return `${minutes} мин ${seconds % 60} с`
}

/**
 * Ждёт реальной загрузки всех изображений внутри rootSelector:
 * img.complete && img.naturalWidth > 0.
 * Пустые src/currentSrc (lazy-заглушки вне вьюпорта) не блокируют ожидание.
 * true — загрузилось, false — вышли по таймауту.
 */
export async function waitForImagesLoaded(
  page: Page,
  rootSelector: string,
  {
    timeout = 20000,
    polling = 200,
    minCount = 1,
  }: { timeout?: number; polling?: number; minCount?: number } = {},
): Promise<boolean> {
  try {
    await page.waitForFunction(
      (sel: string, min: number) => {
        const ready = Array.from(
          document.querySelectorAll<HTMLImageElement>(`${sel} img`),
        ).filter((img) => img.currentSrc || img.src)

        if (ready.length < min) return false
        return ready.every((img) => img.complete && img.naturalWidth > 0)
      },
      { timeout, polling },
      rootSelector,
      minCount,
    )
    return true
  } catch {
    return false
  }
}

/**
 * Ожидание «тишины в сети» вместо фиксированных мс:
 * возвращаемся, когда неактивных запросов нет idleTime мс.
 * Таймаут не считается ошибкой — просто продолжаем работу.
 */
export async function waitForNetworkIdleSafe(
  page: Page,
  {
    timeout = 45000,
    idleTime = 700,
  }: { timeout?: number; idleTime?: number } = {},
): Promise<boolean> {
  try {
    await page.waitForNetworkIdle({ idleTime, timeout })
    return true
  } catch {
    return false
  }
}

/** Сколько якорей постов сейчас в сетке профиля (высота подгруженной ленты). */
export function getGridAnchorCount(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      document.querySelectorAll(
        'div.xg7h5cd a[href*="/p/"], div.xg7h5cd a[href*="/reel/"]',
      ).length,
  )
}

// ---- Трекер сетевой активности + детектор спиннера загрузки ----

export interface INetworkTracker {
  /** Не завершённые запросы прямо сейчас */
  active(): number
  /** Сколько мс прошло с любой сетевой активности */
  quietFor(): number
  dispose(): void
}

/**
 * Счётчик сетевой активности страницы. Надёжнее, чем waitForNetworkIdle:
 * позволяет отличить «сеть молчит» от «мы просто устали ждать».
 */
export function createNetworkTracker(page: Page): INetworkTracker {
  let active = 0
  let lastActivity = Date.now()

  const onStart = () => {
    active++
    lastActivity = Date.now()
  }
  const onEnd = () => {
    active = Math.max(0, active - 1)
    lastActivity = Date.now()
  }

  page.on('request', onStart)
  page.on('requestfinished', onEnd)
  page.on('requestfailed', onEnd)

  return {
    active: () => active,
    quietFor: () => Date.now() - lastActivity,
    dispose: () => {
      page.off('request', onStart)
      page.off('requestfinished', onEnd)
      page.off('requestfailed', onEnd)
    },
  }
}

/**
 * Виден ли реально анимируемый спиннер загрузки.
 * Только role="status" / aria-label Loading с видимыми размерами —
 * без широких классов вроде .x1lliihq, которые совпадают с обычными div.
 */
export function isFeedLoading(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const selectors = [
      '[role="status"]',
      '[aria-label="Loading..."]',
      '[aria-label="Загрузка..."]',
      '[aria-busy="true"] svg',
    ]

    for (const sel of selectors) {
      for (const el of Array.from(document.querySelectorAll(sel))) {
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) continue; // невидимый узел

        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        if (Number(style.opacity) === 0) continue;

        // Настоящий спиннер — анимация внутри (svg/circle с transform)
        const hasAnim =
          el.tagName === 'SVG' ||
          el.querySelector('svg, [class*="spinn"], circle[transform]') !== null;
        if (hasAnim) return true;
      }
    }
    return false;
  })
}