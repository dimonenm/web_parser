import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common'
import puppeteer, { Browser, Page } from 'puppeteer'
import * as path from 'path'
import * as fs from 'fs'
import {
  createNetworkTracker,
  deley,
  formatDuration,
  getGridAnchorCount,
  isFeedLoading,
  makeHTMLFile,
  makeScreenshot,
  saveJsonFile,
  setAuthCookies,
  waitForImagesLoaded,
  waitForNetworkIdleSafe,
} from './instagram.utils'
import {
  IDownloadedPosts,
  IGalleryItem,
  IPost,
  IStatusData,
} from './instagram.interfaces'
import { INetworkTracker } from './instagram.utils'

// Селектор якоря поста в сетке профиля
const GRID_ANCHORS =
  'div.xg7h5cd a[href*="/p/"], div.xg7h5cd a[href*="/reel/"]'

@Injectable()
export class InstagramService {
  private feedLoadTimeout = 180000
  private imageLoadTimeout = 60000
  private modalLoadTimeout = 30000
  private scrollWaitTimeout = 180000   // жёсткий потолок ожидания роста ленты — 3 мин
  private stuckSpinnerTimeout = 60000  // спиннер при молчащей сети — максимум 60 с
  private networkQuietMs = 5000
  private maxStableRounds = 5
  private maxGalleryRuntime = 3 * 60 * 60 * 1000

  // Состояние обработки галереи
  private status: IStatusData = this.createIdleStatus()
  mainDir = path.join(process.cwd(), 'uploads')

  getPostsStatus(): IStatusData {
    const { startedAt, finishedAt } = this.status
    const status: IStatusData = {
      ...this.status,
      elapsedMs: startedAt ? (finishedAt ?? Date.now()) - startedAt : 0,
    }
    console.log('Posts Status was send', {
      id: status.id,
      current: status.current,
      total: status.total,
      running: status.running,
    })
    return status
  }

  private createIdleStatus(): IStatusData {
    return {
      id: '',
      running: false,
      current: 0,
      total: 0,
      scanned: 0,
      round: 0,
      lastShortCode: null,
      startedAt: null,
      finishedAt: null,
      elapsedMs: 0,
      error: null,
    }
  }

  private patchStatus(patch: Partial<IStatusData>): void {
    this.status = { ...this.status, ...patch }
  }

  private async settleFeed(page: Page): Promise<void> {
    await waitForNetworkIdleSafe(page, { timeout: this.feedLoadTimeout })
    await waitForImagesLoaded(page, 'div.xg7h5cd', {
      timeout: this.imageLoadTimeout,
    })
  }

  private async gotoProfile(page: Page, url: string): Promise<void> {
    try {
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: this.feedLoadTimeout,
      })
    } catch (e) {
      console.log('Ошибка загрузки страницы:', (e as Error).message)
    }
    try {
      await page.waitForSelector(GRID_ANCHORS, { timeout: this.feedLoadTimeout })
    } catch {
      console.warn('Сетка постов не появилась, пробуем продолжить.')
    }
    await this.settleFeed(page)
  }

  /**
   * Прокручивает ленту и ждёт реального появления новых якорей.
   * Верхний предел — scrollWaitTimeout (3 мин), проверяется ПОСЛЕ каждого await,
   * чтобы долгие ожидания не пробивали лимит.
   * Залипший спиннер при нулевой сети гасится через stuckSpinnerTimeout.
   */
  private async waitForFeedGrowth(
    page: Page,
    net: INetworkTracker,
    anchorsBefore: number,
  ): Promise<{ grew: boolean; anchors: number; timedOut: boolean }> {
    const hardDeadline = Date.now() + this.scrollWaitTimeout
    let spinnerSince: number | null = null

    const rest = () => hardDeadline - Date.now()
    const anchorsNow = () => getGridAnchorCount(page)

    while (rest() > 0) {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))

      await waitForNetworkIdleSafe(page, {
        timeout: Math.min(15000, Math.max(2000, rest())),
        idleTime: 1500,
      })

      // Проверка лимита сразу после долгого await
      let anchors = await anchorsNow()
      if (anchors > anchorsBefore) {
        return { grew: true, anchors, timedOut: false }
      }
      if (rest() <= 0) break

      await waitForImagesLoaded(page, 'div.xg7h5cd', {
        timeout: Math.min(this.imageLoadTimeout, Math.max(2000, rest())),
      })

      anchors = await anchorsNow()
      if (anchors > anchorsBefore) {
        return { grew: true, anchors, timedOut: false }
      }
      if (rest() <= 0) break

      const loading = await isFeedLoading(page).catch(() => false)
      const networkQuiet =
        net.active() === 0 && net.quietFor() >= this.networkQuietMs

      // Ни роста, ни сети, ни спиннера — это настоящий конец ленты
      if (!loading && networkQuiet) {
        return { grew: false, anchors, timedOut: false }
      }

      // Спиннер есть, а сеть молчит → возможно, залипший DOM-узел
      if (loading && networkQuiet) {
        spinnerSince = spinnerSince ?? Date.now()
        if (Date.now() - spinnerSince >= this.stuckSpinnerTimeout) {
          console.log(
            `Спиннер висит ${Math.round((Date.now() - spinnerSince) / 1000)} с при нулевой сети — считаем загрузку завершённой`,
          )
          return { grew: false, anchors, timedOut: true }
        }
      } else {
        spinnerSince = null
      }

      console.log(
        `Лента ещё грузится (запросов: ${net.active()}, пауза: ${Math.round(net.quietFor() / 1000)} с, спиннер: ${loading}), осталось ждать ${Math.round(rest() / 1000)} с`,
      )
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }

    console.log(
      `Превышен предел ожидания ленты (${this.scrollWaitTimeout / 60000} мин), раунд закрыт`,
    )
    return { grew: false, anchors: await anchorsNow(), timedOut: true }
  }

  async getAllPostsFromGallary(id: string): Promise<string> {
    const url = `https://www.instagram.com/${id}/`
    const galleryStart = Date.now()

    this.status = {
      ...this.createIdleStatus(),
      id,
      running: true,
      startedAt: galleryStart,
    }

    let browser: Browser | null = null
    let page: Page | null = null
    let net: INetworkTracker | null = null

    try {
      browser = await puppeteer.launch({ headless: true })
      await setAuthCookies(browser)
      page = await browser.newPage()

      // Не качаем видео/шрифты — picUrls берутся из DOM
      await page.setRequestInterception(true)
      page.on('request', (req) => {
        const type = req.resourceType()
        if (type === 'media' || type === 'font') {
          req.abort().catch(() => { })
        } else {
          req.continue().catch(() => { })
        }
      })

      await page.setDefaultNavigationTimeout(this.feedLoadTimeout)
      await page.setViewport({ width: 1280, height: 800 })

      net = createNetworkTracker(page)
      await this.gotoProfile(page, url)

      try {
        await page.waitForSelector('div:nth-child(1) > span > span > span', {
          timeout: 10000,
        })
      } catch {
        console.warn('Селектор количества постов не найден.')
      }

      const postCount: number = await page.evaluate((): number => {
        const elem: HTMLSpanElement | null = document.querySelector(
          'div:nth-child(1) > span > span > span',
        )
        if (elem) {
          const digits = elem.innerText.replace(/\D/g, '')
          return digits ? Number(digits) : 0
        }
        return 0
      })

      console.log('postCount: ', postCount)
      this.patchStatus({ total: postCount })

      const processedShortCodes = new Set<string>()
      const posts: IPost[] = []

      let stableRounds = 0
      const maxScrolls = Math.ceil(postCount / 12) + 120

      for (let s = 0; s < maxScrolls; s++) {
        console.log(`--- Раунд прокрутки ${s + 1} ---`)
        this.patchStatus({ round: s + 1 })

        if (!page!.url().includes(`/${id}/`)) {
          console.warn(
            `Неожиданный URL: ${page!.url()}, возвращаемся на профиль`,
          )
          await this.gotoProfile(page!, url)
        }

        // 1. Сбор видимых постов
        const gelleryItems: IGalleryItem[] = await page!.evaluate(() => {
          const items: IGalleryItem[] = []
          const seen = new Set<string>()

          const elems: NodeListOf<HTMLAnchorElement> =
            document.querySelectorAll('div.xg7h5cd a')

          elems.forEach((a: HTMLAnchorElement, index: number) => {
            const href = a.getAttribute('href')
            if (!href) return
            const match = href.match(/\/(p|reel|reels|tv)\/([^/?#]+)/)
            if (!match) return
            const shortCode: string = match[2]
            if (seen.has(shortCode)) return
            seen.add(shortCode)

            const previewImgs = Array.from(
              a.querySelectorAll<HTMLImageElement>('div._aagu img'),
            )
            const picUrls: string[] = previewImgs
              .map((img) => img.currentSrc || img.src)
              .filter((src) => Boolean(src))

            items.push({
              type: match[1] === 'p' ? 'p' : 'reel',
              shortCode,
              index,
              picUrls,
            })
          })

          return items
        })

        // 2. Обработка постов
        let processedThisRound = 0

        for (const item of gelleryItems) {
          if (processedShortCodes.has(item.shortCode)) continue

          const postStart = Date.now()

          if (item.type !== 'p') {
            if (item.picUrls.length === 0) continue
            processedShortCodes.add(item.shortCode)
            processedThisRound++
            posts.push({
              type: item.type,
              shortCode: item.shortCode,
              picUrls: item.picUrls,
            })
            this.patchStatus({
              current: posts.length,
              scanned: processedShortCodes.size,
              lastShortCode: item.shortCode,
            })
            console.log(
              `Рил ${item.shortCode}: ${item.picUrls.length} шт., время: ${formatDuration(Date.now() - postStart)}`,
            )
            continue
          }

          const openModal = async (): Promise<boolean> => {
            const clicked: boolean = await page!.evaluate((code: string) => {
              const a = document.querySelector<HTMLAnchorElement>(
                `div.xg7h5cd a[href*="/p/${code}"]`,
              )
              if (!a) return false
              a.click()
              return true
            }, item.shortCode)

            if (!clicked) return false

            try {
              await page!.waitForSelector('div[role="dialog"]', {
                timeout: this.modalLoadTimeout,
              })
            } catch {
              return false
            }

            const imagesReady = await waitForImagesLoaded(
              page!,
              'div[role="dialog"]',
              { timeout: this.imageLoadTimeout },
            )
            if (!imagesReady) {
              console.warn(
                `Изображения модалки ${item.shortCode} не догрузились`,
              )
            }

            return page!.url().includes(item.shortCode)
          }

          let opened = await openModal()
          if (!opened) {
            try {
              await page!.keyboard.press('Escape')
              await page!.keyboard.press('Escape')
              await this.gotoProfile(page!, url)
            } catch { /* ignore */ }
            opened = await openModal()
          }

          if (!opened) {
            processedShortCodes.delete(item.shortCode)
            processedThisRound--
            await makeScreenshot(page!, item.shortCode)
            console.warn(
              `Модальное окно не открылось для ${item.shortCode}, время: ${formatDuration(Date.now() - postStart)}`,
            )
            continue
          }

          const imgCount: number = await page!.evaluate(
            () => document.querySelectorAll('div._acnb').length,
          )

          console.log(`Пост ${item.shortCode}: слайдов = ${imgCount}`)

          const picsurl: string[] = []
          const seenSrc = new Set<string>()

          const collectSrc = async (): Promise<void> => {
            const srcs: string[] = await page!.evaluate(() => {
              const carouselImgs = document.querySelectorAll<HTMLImageElement>(
                'ul img.x5yr21d.xu96u03.x10l6tqk.x13vifvy.x87ps6o.xh8yej3',
              )
              if (carouselImgs.length > 0) {
                return Array.from(carouselImgs).map(
                  (el) => el.currentSrc || el.src,
                )
              }
              const singleImgs = document.querySelectorAll<HTMLImageElement>(
                'div[role="dialog"] img.xu96u03',
              )
              return Array.from(singleImgs).map(
                (el) => el.currentSrc || el.src,
              )
            })
            for (const src of srcs) {
              if (src && !seenSrc.has(src)) {
                seenSrc.add(src)
                picsurl.push(src)
              }
            }
          }

          await collectSrc()

          for (let slide = 1; slide < imgCount; slide++) {
            const before = picsurl.length
            await page!.evaluate(() => {
              document.querySelector<HTMLButtonElement>(
                'button._afxw._al46._al47',
              )?.click()
            })
            await waitForImagesLoaded(page!, 'div[role="dialog"]', {
              timeout: this.imageLoadTimeout,
            })
            await collectSrc()

            if (picsurl.length === before) {
              await waitForNetworkIdleSafe(page!, {
                timeout: this.imageLoadTimeout,
              })
              await collectSrc()
            }
          }

          console.log(
            `  picsurl: ${picsurl.length}, время: ${formatDuration(Date.now() - postStart)}`,
          )
          posts.push({
            type: item.type,
            shortCode: item.shortCode,
            picUrls: picsurl,
          })
          processedShortCodes.add(item.shortCode)
          this.patchStatus({
            current: posts.length,
            scanned: processedShortCodes.size,
            lastShortCode: item.shortCode,
          })

          await page!.keyboard.press('Escape')
          await page!
            .waitForFunction(
              () => !document.querySelector('div[role="dialog"]'),
              { timeout: this.modalLoadTimeout, polling: 200 },
            )
            .catch(() => { })
        }

        console.log(
          `Обработано за раунд: ${processedThisRound}, всего постов: ${posts.length}`,
        )

// 3. Прокрутка с ожиданием реального роста ленты
        const anchorsBefore = await getGridAnchorCount(page!)
        const { grew, anchors, timedOut } = await this.waitForFeedGrowth(
          page!,
          net!,
          anchorsBefore,
        )

        // 4. Конец ленты
        if (grew) {
          stableRounds = 0
        } else {
          console.log(
            `Новых постов нет (${anchors} якорей${timedOut ? ', по таймауту' : ''}), попытка ${stableRounds + 1}/${this.maxStableRounds}`,
          )
          stableRounds++

          // Таймаут ожидания = не доказанный конец ленты, но и не рост:
          // сбрасываем счётчик, если сеть снова ожила
          if (stableRounds >= this.maxStableRounds) {
            if (net!.active() > 0 || net!.quietFor() < this.networkQuietMs) {
              console.log('Сеть снова активна — даём ещё шанс')
              stableRounds = 0
            } else {
              console.log('Лента больше не грузится, выходим из цикла')
              break
            }
          }
        }

        if (Date.now() - galleryStart > this.maxGalleryRuntime) {
          console.log(
            `Исчерпан бюджет времени (${this.maxGalleryRuntime / 3600000} ч), выходим`,
          )
          break
        }
      }

      console.log('Итого постов с картинками:', posts.length)
      console.log(
        `Общее время обработки галереи: ${formatDuration(Date.now() - galleryStart)}`,
      )

      if (posts.length) {
        saveJsonFile(this.mainDir, `${id}_Gallery`, posts)
      }

      return JSON.stringify(posts)
    } catch (e) {
      this.patchStatus({ error: (e as Error).message })
      throw e
    } finally {
      net?.dispose()
      await browser?.close().catch(() => { })
      this.patchStatus({ running: false, finishedAt: Date.now() })
    }
  }

  async getAllDownloadedPosts(): Promise<IDownloadedPosts[]> {
    let fileNames: string[] = []
    try {
      fileNames = await fs.promises.readdir(this.mainDir)
    } catch (e) {
      console.warn(
        `Папка ${this.mainDir} недоступна: ${(e as Error).message}`,
      )
      return []
    }

    const galleryFiles = fileNames.filter((name) =>
      name.endsWith('_Gallery.json'),
    )
    const downloadedPosts: IDownloadedPosts[] = []

    for (const fileName of galleryFiles) {
      const filePath = path.join(this.mainDir, fileName)
      const id = fileName.replace(/_Gallery\.json$/, '')

      try {
        const rawData = await fs.promises.readFile(filePath, 'utf-8')
        const posts: IPost[] = JSON.parse(rawData)
        const firstPicUrl = posts?.[0]?.picUrls?.[0]
        if (!id || !firstPicUrl) continue

        downloadedPosts.push({
          id,
          firstPicUrl,
          postsCount: Array.isArray(posts) ? posts.length : 0,
        })
      } catch (e) {
        console.warn(
          `Не удалось прочитать ${filePath}: ${(e as Error).message}`,
        )
      }
    }

    return downloadedPosts
  }

  async getDownloadedPosts(id: string): Promise<IPost[]> {
    const safeId = path.basename(id)
    if (!safeId) return []

    const filePath = path.join(this.mainDir, `${safeId}_Gallery.json`)

    try {
      const rawData = await fs.promises.readFile(filePath, 'utf-8')
      const posts: unknown = JSON.parse(rawData)
      return Array.isArray(posts) ? (posts as IPost[]) : []
    } catch (e) {
      console.warn(`Не удалось прочитать ${filePath}: ${(e as Error).message}`)
      return []
    }
  }

  async deleteDownloadedPosts(
    id: string,
  ): Promise<{ id: string; deleted: boolean }> {
    const safeId = path.basename(id ?? '')
    if (!safeId) throw new BadRequestException('id не передан')

    const filePath = path.join(this.mainDir, `${safeId}_Gallery.json`)

    try {
      await fs.promises.rm(filePath, { force: true })
    } catch (e) {
      console.warn(`Не удалось удалить ${filePath}: ${(e as Error).message}`)
      throw new InternalServerErrorException('Не удалось удалить файл галереи')
    }

    return { id: safeId, deleted: true }
  }
}