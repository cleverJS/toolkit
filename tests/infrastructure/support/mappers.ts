import { Ref } from '@mikro-orm/core'

import { IMapper } from '../../../src'

import { NovelEntity, WriterEntity } from './library'

export interface IBook {
  id?: number
  title: string | null
  author: Ref<WriterEntity>
}

export class AuthorRenamingMapper implements IMapper<IBook, NovelEntity> {
  public toDomain(entity: NovelEntity): IBook {
    return { id: entity.id, title: entity.title, author: entity.writer }
  }

  public toEntity(data: IBook): NovelEntity {
    return Object.assign(new NovelEntity(), { title: data.title, writer: data.author })
  }

  public toPersistence(domain: Partial<IBook>): Partial<NovelEntity> {
    return { title: domain.title, writer: domain.author }
  }

  public getFieldMapping(): Record<string, string> | undefined {
    return undefined
  }
}

export class NovelDraft {
  public constructor(
    public title: string,
    public writer: Ref<WriterEntity>
  ) {}

  public get heading(): string {
    return this.title.toUpperCase()
  }
}

export class NovelDraftMapper implements IMapper<NovelDraft, NovelEntity> {
  public toDomain(entity: NovelEntity): NovelDraft {
    return new NovelDraft(entity.title ?? '', entity.writer)
  }

  public toEntity(data: NovelDraft): NovelEntity {
    return Object.assign(new NovelEntity(), { title: data.heading, writer: data.writer })
  }

  public toPersistence(domain: Partial<NovelDraft>): Partial<NovelEntity> {
    return { title: domain.title }
  }

  public getFieldMapping(): Record<string, string> | undefined {
    return undefined
  }
}

export interface ISignedNovel {
  id?: number
  title: string
  writer: Ref<WriterEntity>
}

export class WriterNameInTitleMapper implements IMapper<ISignedNovel, NovelEntity> {
  public toDomain(entity: NovelEntity): ISignedNovel {
    return { id: entity.id, title: entity.title ?? '', writer: entity.writer }
  }

  public toEntity(data: ISignedNovel): NovelEntity {
    return Object.assign(new NovelEntity(), { title: `${data.writer.unwrap().name}/${data.title}`, writer: data.writer })
  }

  public toPersistence(domain: Partial<ISignedNovel>): Partial<NovelEntity> {
    return { title: domain.title }
  }

  public getFieldMapping(): Record<string, string> | undefined {
    return undefined
  }
}

export class SealedDraft {
  readonly #seal = 'S'

  public constructor(
    public title: string,
    public writer: Ref<WriterEntity>
  ) {}

  public get heading(): string {
    return `${this.#seal}-${this.title}`
  }
}

export class SealedDraftMapper implements IMapper<SealedDraft, NovelEntity> {
  public toDomain(entity: NovelEntity): SealedDraft {
    return new SealedDraft(entity.title ?? '', entity.writer)
  }

  public toEntity(data: SealedDraft): NovelEntity {
    return Object.assign(new NovelEntity(), { title: data.heading, writer: data.writer })
  }

  public toPersistence(domain: Partial<SealedDraft>): Partial<NovelEntity> {
    return { title: domain.title }
  }

  public getFieldMapping(): Record<string, string> | undefined {
    return undefined
  }
}
