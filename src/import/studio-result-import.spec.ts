import { Prisma } from '@prisma/client';
import { getStudioResult, inspectStudioResult } from './studio-result-import';

const kickoff = new Date('2027-01-04T11:00:00.000Z');
const actual = '2027-01-04T11:12:00.000Z';

const uploadedResult = (webMatchId = 'web-match') => {
  const buffer = Buffer.from(
    JSON.stringify({
      format: 'sztufa-studio-result-v1',
      sourceMatchId: 'local-match',
      webMatchId,
      match: {
        seasonId: 'season',
        homeTeamId: 'home',
        awayTeamId: 'away',
        homeScore: 1,
        awayScore: 0,
        matchDate: actual,
        location: '测试球场',
        events: [],
        lineups: [],
      },
    }),
  );
  return getStudioResult([{ buffer, originalname: 'result.json' } as Express.Multer.File])!;
};

const database = (target: object | null = {}) => {
  const findMany = jest.fn();
  return {
    season: { findUnique: jest.fn().mockResolvedValue({ name: '验收赛季', type: 'CUP' }) },
    seasonTeamProfile: {
      findMany: jest.fn().mockResolvedValue([
        { teamId: 'home', teamName: '主队' },
        { teamId: 'away', teamName: '客队' },
      ]),
    },
    seasonTeamPlayer: { findMany: jest.fn().mockResolvedValue([]) },
    match: {
      findMany,
      findUnique: jest.fn().mockImplementation(
        ({ where }) =>
          where.id === 'web-match' &&
          target && {
            id: where.id,
            seasonId: 'season',
            homeTeamId: 'home',
            awayTeamId: 'away',
            matchDate: kickoff,
            location: '测试球场',
            status: 'scheduled',
            ...target,
          },
      ),
    },
  };
};

it('updates the chosen fixture and preserves its planned kickoff when the actual kickoff differs', async () => {
  const db = database();
  const result = await inspectStudioResult(
    db as unknown as Prisma.TransactionClient,
    uploadedResult(),
  );
  expect(result.existing?.id).toBe('web-match');
  expect(result.data.matchDate).toEqual(kickoff);
  expect(result.preview.update.matches).toBe(1);
  expect(result.preview.create.matches).toBe(0);
  expect(db.match.findMany).not.toHaveBeenCalled();
});

it('rejects a missing fixture or a fixture with different teams without creating a match', async () => {
  await expect(
    inspectStudioResult(database(null) as unknown as Prisma.TransactionClient, uploadedResult()),
  ).rejects.toThrow('找不到关联的主站比赛');
  await expect(
    inspectStudioResult(
      database({ awayTeamId: 'other' }) as unknown as Prisma.TransactionClient,
      uploadedResult(),
    ),
  ).rejects.toThrow('关联有冲突');
});
