import 'dotenv/config';
import { NestFactory } from '@nestjs/core'
import { AppModule } from './app.module'

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {cors: true})
  await app.listen(process.env.PORT ?? 3000)
}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason)
})

bootstrap()
