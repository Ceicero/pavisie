import { describe, expect, it } from 'vitest';
import {
  buildWelcomeEmbed,
  normalizeWelcomeDmMessage,
  isAllowedImageUrl,
  welcomeEmbedImageUrl,
} from '../src/components/dashboard/roles/welcome-goodbye-tab';

const IMAGE = 'https://cdn.example.com/welcome.png';

describe('welcomeEmbedImageUrl', () => {
  it('reads embed.image.url', () => {
    expect(welcomeEmbedImageUrl({ title: 'Hi', image: { url: IMAGE } })).toBe(IMAGE);
  });

  it("returns '' when there is no embed, no image, or a malformed image", () => {
    expect(welcomeEmbedImageUrl(null)).toBe('');
    expect(welcomeEmbedImageUrl(undefined)).toBe('');
    expect(welcomeEmbedImageUrl({ title: 'Hi' })).toBe('');
    expect(welcomeEmbedImageUrl({ image: IMAGE })).toBe('');
    expect(welcomeEmbedImageUrl({ image: { url: 42 } })).toBe('');
  });
});

describe('isAllowedImageUrl', () => {
  it('allows blank, http, and https public URLs', () => {
    expect(isAllowedImageUrl('')).toBe(true);
    expect(isAllowedImageUrl('   ')).toBe(true);
    expect(isAllowedImageUrl(IMAGE)).toBe(true);
    expect(isAllowedImageUrl('http://cdn.example.com/welcome.png')).toBe(true);
  });

  it('rejects other schemes, non-URLs, and private or loopback hosts', () => {
    for (const raw of [
      'javascript:alert(1)',
      'ftp://example.com/a.png',
      'not a url',
      'https://localhost/a.png',
      'https://127.0.0.1/a.png',
      'https://10.0.0.5/a.png',
      'https://192.168.1.2/a.png',
      'https://intranet/a.png',
    ]) {
      expect(isAllowedImageUrl(raw)).toBe(false);
    }
  });
});

describe('buildWelcomeEmbed', () => {
  const existing = {
    title: 'Old title',
    description: 'Old description',
    color: '#000000',
    footer: { text: 'Old footer' },
    image: { url: IMAGE },
    fields: [{ name: 'A', value: 'B' }],
  };

  it('keeps an existing image on save when the title and description are set', () => {
    const embed = buildWelcomeEmbed({
      existing,
      title: 'Welcome',
      description: 'Hello',
      color: '#e5e5e5',
      footer: 'Footer',
      imageUrl: IMAGE,
    });
    expect(embed).toEqual({
      fields: [{ name: 'A', value: 'B' }],
      title: 'Welcome',
      description: 'Hello',
      color: '#e5e5e5',
      footer: { text: 'Footer' },
      image: { url: IMAGE },
    });
  });

  it('keeps an existing image on save when the title and description are blank', () => {
    const embed = buildWelcomeEmbed({
      existing,
      title: '',
      description: '',
      color: '#e5e5e5',
      footer: '',
      imageUrl: IMAGE,
    });
    expect(embed).toEqual({
      fields: [{ name: 'A', value: 'B' }],
      color: '#e5e5e5',
      image: { url: IMAGE },
    });
  });

  it('removes the image when the field is cleared', () => {
    const embed = buildWelcomeEmbed({
      existing,
      title: 'Welcome',
      description: '',
      color: '#e5e5e5',
      footer: '',
      imageUrl: '  ',
    });
    expect(embed).not.toHaveProperty('image');
    expect(embed).toMatchObject({ title: 'Welcome', fields: [{ name: 'A', value: 'B' }] });
  });

  it('returns null when nothing is set and there are no other stored keys', () => {
    expect(
      buildWelcomeEmbed({ existing: null, title: '', description: '', color: '#e5e5e5', footer: '', imageUrl: '' }),
    ).toBeNull();
  });

  it('saves an image-only embed when there was no stored embed', () => {
    expect(
      buildWelcomeEmbed({ existing: null, title: '', description: '', color: '#e5e5e5', footer: '', imageUrl: IMAGE }),
    ).toEqual({ color: '#e5e5e5', image: { url: IMAGE } });
  });

  it('saves a new footer-only embed instead of null', () => {
    expect(
      buildWelcomeEmbed({
        existing: null,
        title: '',
        description: '',
        color: '#e5e5e5',
        footer: 'Bye',
        imageUrl: '',
      }),
    ).toEqual({ color: '#e5e5e5', footer: { text: 'Bye' } });
  });

  it('keeps an existing footer-only embed on an unchanged re-save', () => {
    expect(
      buildWelcomeEmbed({
        existing: { color: '#e5e5e5', footer: { text: 'Bye' } },
        title: '',
        description: '',
        color: '#e5e5e5',
        footer: 'Bye',
        imageUrl: '',
      }),
    ).toEqual({ color: '#e5e5e5', footer: { text: 'Bye' } });
  });
});

describe('normalizeWelcomeDmMessage', () => {
  it('turns blank, whitespace-only, null, and undefined into null', () => {
    expect(normalizeWelcomeDmMessage('')).toBeNull();
    expect(normalizeWelcomeDmMessage('   ')).toBeNull();
    expect(normalizeWelcomeDmMessage('\n\t')).toBeNull();
    expect(normalizeWelcomeDmMessage(null)).toBeNull();
    expect(normalizeWelcomeDmMessage(undefined)).toBeNull();
  });

  it('keeps non-blank text as typed, including surrounding spaces', () => {
    expect(normalizeWelcomeDmMessage('Hey {mention}, welcome to {server}')).toBe(
      'Hey {mention}, welcome to {server}',
    );
    expect(normalizeWelcomeDmMessage(' Hey {user} ')).toBe(' Hey {user} ');
  });
});
