import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import puppeteer, { Browser, Page } from 'puppeteer';
import * as path from 'path';
import * as fs from 'fs';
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
} from './instagram.utils';
import {
  IDownloadedPosts,
  IGalleryItem,
  IPost,
  IStatusData,
} from './instagram.interfaces';
import { INetworkTracker } from './instagram.utils';

// Селектор якоря поста в сетке профиля
const GRID_ANCHORS =
  'div.xg7h5cd a[href*="/p/"], div.xg7h5cd a[href*="/reel/"]';

@Injectable()
export class InstagramService {
  private feedLoadTimeout = 180000;
  private imageLoadTimeout = 60000;
  private modalLoadTimeout = 30000;
  private scrollWaitTimeout = 180000;
  private stuckSpinnerTimeout = 60000;
  private networkQuietMs = 5000;
  private maxStableRounds = 5;
  private maxGalleryRuntime = 3 * 60 * 60 * 1000;

  // Состояние обработки галереи
  private status: IStatusData = this.createIdleStatus();
  mainDir = path.join(process.cwd(), 'uploads');

  getPostsStatus(): IStatusData {
    const { startedAt, finishedAt } = this.status;
    const status: IStatusData = {
      ...this.status,
      elapsedMs: startedAt ? (finishedAt ?? Date.now()) - startedAt : 0,
    };
    console.log('Posts Status was send', {
      id: status.id,
      current: status.current,
      total: status.total,
      running: status.running,
    });
    return status;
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
    };
  }

  private patchStatus(patch: Partial<IStatusData>): void {
    this.status = { ...this.status, ...patch };
  }

  private async settleFeed(page: Page): Promise<void> {
    await waitForNetworkIdleSafe(page, { timeout: this.feedLoadTimeout });
    await waitForImagesLoaded(page, 'div.xg7h5cd', {
      timeout: this.imageLoadTimeout,
    });
  }

  private async gotoProfile(page: Page, url: string): Promise<void> {
    try {
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: this.feedLoadTimeout,
      });
    } catch (e) {
      console.log('Ошибка загрузки страницы:', (e as Error).message);
    }
    try {
      await page.waitForSelector(GRID_ANCHORS, {
        timeout: this.feedLoadTimeout,
      });
    } catch {
      console.warn('Сетка постов не появилась, пробуем продолжить.');
    }
    await this.settleFeed(page);
  }

  /**
   * Прокручивает страницу на один экран и ждёт загрузки нового контента.
   * Возвращает true, если количество якорей изменилось.
   */
  private async scrollOneViewport(
    page: Page,
    net: INetworkTracker,
  ): Promise<boolean> {
    const anchorsBefore = getGridAnchorCount(page);
    const innerHeight = await page.evaluate(() => window.innerHeight);

    await page.mouse.wheel({ deltaY: innerHeight * 0.75 });
    await deley(600);

    await waitForNetworkIdleSafe(page, {
      timeout: Math.min(15000, Math.max(2000, this.scrollWaitTimeout - 10000)),
      idleTime: 1500,
    });
    await waitForImagesLoaded(page, 'div.xg7h5cd', {
      timeout: Math.min(this.imageLoadTimeout, 15000),
    });

    const anchorsAfter = await getGridAnchorCount(page);
    return anchorsAfter > (await anchorsBefore);
  }

  /**
   * Фаза 1 — медленная прокрутка вниз с индексацией якорей.
   * Возвращает Map<shortCode, IGalleryItem>.
   */
  private async indexGrid(
    page: Page,
    net: INetworkTracker,
    postCount: number,
  ): Promise<Map<string, IGalleryItem>> {
    const items = new Map<string, IGalleryItem>();
    let stableRounds = 0;
    const maxScrolls = Math.ceil(postCount / 12) + 120;
    let lastAnchorCount = 0;

    console.log('--- Фаза 1: индексация сетки ---');

    for (let s = 0; s < maxScrolls; s++) {
      this.patchStatus({ round: s + 1 });

      if (!page.url().includes('/')) {
        await this.gotoProfile(page, `https://www.instagram.com/`);
      }

      // Прокрутка на один экран
      const grew = await this.scrollOneViewport(page, net);
      if (grew) {
        stableRounds = 0;
      } else {
        stableRounds++;
      }

      // Собираем видимые якоря
      const gridItems = await page.evaluate(() => {
        const seen = new Set<string>();
        const result: IGalleryItem[] = [];

        const elems = document.querySelectorAll<HTMLAnchorElement>(
          'div.xg7h5cd a[href*="/p/"], div.xg7h5cd a[href*="/reel/"]',
        );

        for (const a of elems) {
          const href = a.getAttribute('href');
          if (!href) continue;
          const match = href.match(/\/(p|reel|reels|tv)\/([^/?#]+)/);
          if (!match) continue;
          const shortCode = match[2];
          if (seen.has(shortCode)) continue;
          seen.add(shortCode);

          const previewImgs = Array.from(
            a.querySelectorAll<HTMLImageElement>('div._aagu img'),
          );
          const picUrls = previewImgs
            .map((img) => img.currentSrc || img.src)
            .filter((src) => Boolean(src));

          result.push({
            type: match[1] === 'p' ? 'p' : 'reel',
            shortCode,
            index: result.length,
            picUrls,
          });
        }
        return result;
      });

      for (const item of gridItems) {
        if (!items.has(item.shortCode)) {
          items.set(item.shortCode, item);
        }
      }

      const currentCount = items.size;
      this.patchStatus({
        current: currentCount,
        scanned: currentCount,
        lastShortCode:
          currentCount > 0 ? [...items.values()].pop()!.shortCode : null,
      });

      console.log(
        `Индексация раунд ${s + 1}: ${currentCount} уникальных якорей (было ${lastAnchorCount})`,
      );

      // Выход по факту — все посты собраны
      if (postCount > 0 && currentCount >= postCount) {
        console.log(
          `Достигнут postCount: ${currentCount}/${postCount} — индексация завершена`,
        );
        break;
      }

      // Конец ленты: несколько раундов без роста
      if (stableRounds >= this.maxStableRounds) {
        console.log(
          `Лента исчерпана после ${s + 1} раундов (${currentCount} якорей)`,
        );
        break;
      }

      lastAnchorCount = currentCount;
    }

    console.log(`Индексация завершена: ${items.size} якорей`);
    return items;
  }

  /**
   * Фаза 2 — открытие модалки и сбор картинок.
   */
  private async processPostFromModal(
    page: Page,
    shortCode: string,
    item: IGalleryItem,
  ): Promise<IPost | null> {
    const postStart = Date.now();

    if (item.type !== 'p') {
      if (item.picUrls.length === 0) {
        return null;
      }
      return {
        type: item.type,
        shortCode,
        picUrls: item.picUrls,
      };
    }

    // Скроллим якорь в центр, чтобы Instagram его отрендерил
    await page.evaluate((code: string) => {
      const a = document.querySelector<HTMLAnchorElement>(
        `div.xg7h5cd a[href*="/p/${code}"]`,
      );
      if (a) {
        a.scrollIntoView({ block: 'center', inline: 'center' });
      }
    }, shortCode);
    await deley(400);

    // Клик по якорю
    const clicked = await page.evaluate((code: string) => {
      const a = document.querySelector<HTMLAnchorElement>(
        `div.xg7h5cd a[href*="/p/${code}"]`,
      );
      if (!a) return false;
      a.click();
      return true;
    }, shortCode);

    if (!clicked) {
      console.warn(`Якорь не найден для ${shortCode}`);
      return null;
    }

    try {
      await page.waitForSelector('div[role="dialog"]', {
        timeout: this.modalLoadTimeout,
      });
    } catch {
      console.warn(`Модалка не открылась для ${shortCode}`);
      return null;
    }

    await waitForImagesLoaded(page, 'div[role="dialog"]', {
      timeout: this.imageLoadTimeout,
    });

    if (!page.url().includes(shortCode)) {
      console.warn(`URL не содержит shortCode для ${shortCode}`);
      return null;
    }

    const imgCount = await page.evaluate(
      () => document.querySelectorAll('div._acnb').length,
    );
    console.log(`Пост ${shortCode}: слайдов = ${imgCount}`);

    const picsurl: string[] = [];
    const seenSrc = new Set<string>();

    const collectSrc = async (): Promise<void> => {
      const srcs = await page.evaluate(() => {
        const carouselImgs = document.querySelectorAll<HTMLImageElement>(
          'ul img.x5yr21d.xu96u03.x10l6tqk.x13vifvy.x87ps6o.xh8yej3',
        );
        if (carouselImgs.length > 0) {
          return Array.from(carouselImgs).map((el) => el.currentSrc || el.src);
        }
        const singleImgs = document.querySelectorAll<HTMLImageElement>(
          'div[role="dialog"] img.xu96u03',
        );
        return Array.from(singleImgs).map((el) => el.currentSrc || el.src);
      });
      for (const src of srcs) {
        if (src && !seenSrc.has(src)) {
          seenSrc.add(src);
          picsurl.push(src);
        }
      }
    };

    await collectSrc();

    for (let slide = 1; slide < imgCount; slide++) {
      const before = picsurl.length;
      await page.evaluate(() => {
        document
          .querySelector<HTMLButtonElement>('button._afxw._al46._al47')
          ?.click();
      });
      await waitForImagesLoaded(page, 'div[role="dialog"]', {
        timeout: this.imageLoadTimeout,
      });
      await collectSrc();

      if (picsurl.length === before) {
        await waitForNetworkIdleSafe(page, {
          timeout: this.imageLoadTimeout,
        });
        await collectSrc();
      }
    }

    console.log(
      `  picsurl: ${picsurl.length}, время: ${formatDuration(Date.now() - postStart)}`,
    );

    return {
      type: item.type,
      shortCode,
      picUrls: picsurl,
    };
  }

  async getAllPostsFromGallary(id: string): Promise<string> {
    const url = `https://www.instagram.com/${id}/`;
    const galleryStart = Date.now();

    this.status = {
      ...this.createIdleStatus(),
      id,
      running: true,
      startedAt: galleryStart,
    };

    let browser: Browser | null = null;
    let page: Page | null = null;
    let net: INetworkTracker | null = null;

    try {
      browser = await puppeteer.launch({ headless: true });
      await setAuthCookies(browser);
      page = await browser.newPage();

      // Не качаем видео/шрифты — picUrls берутся из DOM
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const type = req.resourceType();
        if (type === 'media' || type === 'font') {
          req.abort().catch(() => {});
        } else {
          req.continue().catch(() => {});
        }
      });

      await page.setDefaultNavigationTimeout(this.feedLoadTimeout);
      await page.setViewport({ width: 1280, height: 800 });

      net = createNetworkTracker(page);
      await this.gotoProfile(page, url);

      try {
        await page.waitForSelector('div:nth-child(1) > span > span > span', {
          timeout: 10000,
        });
      } catch {
        console.warn('Селектор количества постов не найден.');
      }

      const postCount: number = await page.evaluate((): number => {
        const elem = document.querySelector<HTMLSpanElement>(
          'div:nth-child(1) > span > span > span',
        );
        if (elem) {
          const digits = elem.innerText.replace(/\D/g, '');
          return digits ? Number(digits) : 0;
        }
        return 0;
      });

      console.log('postCount: ', postCount);
      this.patchStatus({ total: postCount });

      const processedShortCodes = new Set<string>();
      const posts: IPost[] = [];

      // ===== Фаза 1: индексация =====
      const gridItems = await this.indexGrid(page, net, postCount);

      // ===== Фаза 2: обработка постов =====
      console.log('--- Фаза 2: обработка постов ---');

      let processedThisRound = 0;
      for (const [shortCode, item] of gridItems) {
        if (processedShortCodes.has(shortCode)) continue;

        const postStart = Date.now();

        const post = await this.processPostFromModal(page, shortCode, item);

        if (post) {
          processedShortCodes.add(post.shortCode);
          processedThisRound++;
          posts.push(post);
          this.patchStatus({
            current: posts.length,
            scanned: processedShortCodes.size,
            lastShortCode: post.shortCode,
          });
          console.log(
            `Обработан ${post.shortCode} (${post.type}), ${post.picUrls.length} картинок`,
          );
        } else {
          // Помечаем как обработанный, чтобы не крутить снова
          processedShortCodes.add(shortCode);
        }

        // Закрываем модалку
        try {
          await page.keyboard.press('Escape');
          await page
            .waitForFunction(
              () => !document.querySelector('div[role="dialog"]'),
              { timeout: this.modalLoadTimeout, polling: 200 },
            )
            .catch(() => {});
        } catch {
          // игнорируем
        }
      }

      console.log(
        `Обработано за раунд: ${processedThisRound}, всего постов: ${posts.length}`,
      );

      // Проверка полноты
      if (postCount > 0 && posts.length < postCount) {
        console.warn(
          `Собрано ${posts.length} из ${postCount} — лента прокручена не полностью`,
        );
      }

      console.log('Итого постов с картинками:', posts.length);
      console.log(
        `Общее время обработки галереи: ${formatDuration(Date.now() - galleryStart)}`,
      );

      if (posts.length) {
        saveJsonFile(this.mainDir, `${id}_Gallery`, posts);
      }

      return JSON.stringify(posts);
    } catch (e) {
      this.patchStatus({ error: (e as Error).message });
      throw e;
    } finally {
      net?.dispose();
      await browser?.close().catch(() => {});
      this.patchStatus({ running: false, finishedAt: Date.now() });
    }
  }

  async getAllDownloadedPosts(): Promise<IDownloadedPosts[]> {
    let fileNames: string[] = [];
    try {
      fileNames = await fs.promises.readdir(this.mainDir);
    } catch (e) {
      console.warn(`Папка ${this.mainDir} недоступна: ${(e as Error).message}`);
      return [];
    }

    const galleryFiles = fileNames.filter((name) =>
      name.endsWith('_Gallery.json'),
    );
    const downloadedPosts: IDownloadedPosts[] = [];

    for (const fileName of galleryFiles) {
      const filePath = path.join(this.mainDir, fileName);
      const id = fileName.replace(/_Gallery\.json$/, '');

      try {
        const rawData = await fs.promises.readFile(filePath, 'utf-8');
        const posts: IPost[] = JSON.parse(rawData);
        const firstPicUrl = posts?.[0]?.picUrls?.[0];
        if (!id || !firstPicUrl) continue;

        downloadedPosts.push({
          id,
          firstPicUrl,
          postsCount: Array.isArray(posts) ? posts.length : 0,
        });
      } catch (e) {
        console.warn(
          `Не удалось прочитать ${filePath}: ${(e as Error).message}`,
        );
      }
    }

    return downloadedPosts;
  }

  async getDownloadedPosts(id: string): Promise<IPost[]> {
    const safeId = path.basename(id ?? '');
    if (!safeId) return [];

    const filePath = path.join(this.mainDir, `${safeId}_Gallery.json`);

    try {
      const rawData = await fs.promises.readFile(filePath, 'utf-8');
      const posts: unknown = JSON.parse(rawData);
      return Array.isArray(posts) ? (posts as IPost[]) : [];
    } catch (e) {
      console.warn(`Не удалось прочитать ${filePath}: ${(e as Error).message}`);
      return [];
    }
  }

  async deleteDownloadedPosts(
    id: string,
  ): Promise<{ id: string; deleted: boolean }> {
    const safeId = path.basename(id ?? '');
    if (!safeId) throw new BadRequestException('id не передан');

    const filePath = path.join(this.mainDir, `${safeId}_Gallery.json`);

    try {
      await fs.promises.rm(filePath, { force: true });
    } catch (e) {
      console.warn(`Не удалось удалить ${filePath}: ${(e as Error).message}`);
      throw new InternalServerErrorException('Не удалось удалить файл галереи');
    }

    return { id: safeId, deleted: true };
  }
}
