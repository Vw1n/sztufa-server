import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { createHash } from 'node:crypto';
import { CreateMatchDto } from '../match/dto/create-match.dto';
import { MatchDataWriterService } from '../match/match-data-writer.service';
import { resolveMatchOutcome } from '../match/match-outcome';
import { asRecord, ImportParser } from './import-parser';
import { ImportWriter } from './import-writer';

const FORMAT = 'sztufa-studio-result-v1';

export function getStudioResult(files: Express.Multer.File[]) {
  const documents = files.map((file) => {
    try {
      return asRecord(JSON.parse(file.buffer.toString('utf8')));
    } catch {
      return null;
    }
  });
  const document = documents.find((value) => value?.format === FORMAT);
  if (!document) return null;
  if (files.length !== 1) throw new BadRequestException('记分台赛果请单独上传，一次一场。');
  const webMatchId = document.webMatchId;
  if (
    webMatchId !== undefined &&
    (typeof webMatchId !== 'string' || !webMatchId.trim() || webMatchId.length > 150)
  ) {
    throw new BadRequestException('主站比赛 ID 无效。');
  }
  if (
    typeof document.sourceMatchId !== 'string' ||
    !document.sourceMatchId.trim() ||
    document.sourceMatchId.length > 150 ||
    !asRecord(document.match)
  ) {
    throw new BadRequestException('记分台赛果缺少有效的比赛编号或比赛资料。');
  }
  return { sourceId: document.sourceMatchId, webMatchId, match: document.match, file: files[0] };
}

type StudioResult = NonNullable<ReturnType<typeof getStudioResult>>;

export async function inspectStudioResult(db: Prisma.TransactionClient, result: StudioResult) {
  const dto = plainToInstance(CreateMatchDto, result.match);
  const {
    seasonId,
    homeTeamId,
    awayTeamId,
    matchDate,
    location,
    homeScore,
    awayScore,
    lineups,
    events,
  } = dto;
  if (
    (await validate(dto, { whitelist: true, forbidNonWhitelisted: true })).length ||
    !seasonId ||
    !homeTeamId ||
    !awayTeamId ||
    homeTeamId === awayTeamId ||
    !matchDate ||
    !location?.trim() ||
    homeScore == null ||
    awayScore == null ||
    !lineups ||
    !events ||
    lineups.some((item) => !item?.playerId || !item.teamType || !item.lineupType) ||
    events.some((item) => !item?.teamType || !item.eventType || !item.eventTime)
  ) {
    throw new BadRequestException('赛果的赛季、球队、时间、比分、阵容或事件无效。');
  }

  const kickoff = new Date(matchDate);
  if (!Number.isFinite(kickoff.getTime())) throw new BadRequestException('比赛日期无效。');
  const season = await db.season.findUnique({ where: { id: seasonId } });
  if (!season) throw new BadRequestException('当前环境找不到该赛季，请核对记分台的名单来源。');
  const teams = await db.seasonTeamProfile.findMany({
    where: { seasonId, teamId: { in: [homeTeamId, awayTeamId] }, team: { deletedAt: null } },
    select: { teamId: true, teamName: true },
  });
  if (teams.length !== 2) throw new BadRequestException('主客队必须属于所选赛季。');

  const references = [
    ...lineups.map((item) => ({ id: item.playerId, side: item.teamType })),
    ...events.flatMap((event) =>
      [event.playerId, event.subPlayerId, event.assistPlayerId].map((id) => ({
        id,
        side: event.teamType,
      })),
    ),
  ];
  const roster = await db.seasonTeamPlayer.findMany({
    where: { seasonId, playerId: { in: references.flatMap(({ id }) => (id ? [id] : [])) } },
    select: { playerId: true, teamId: true },
  });
  const playerTeam = new Map(roster.map((player) => [player.playerId, player.teamId]));
  if (
    new Set(lineups.map((item) => item.playerId)).size !== lineups.length ||
    references.some(
      ({ id, side }) => id && playerTeam.get(id) !== (side === 'home' ? homeTeamId : awayTeamId),
    )
  ) {
    throw new BadRequestException('比赛阵容有重复球员，或事件球员不属于该赛季对应球队。');
  }

  const legacyGameId = `studio:${result.sourceId}`;
  const include = { events: true, goals: true, lineups: true } as const;
  const linked = await db.match.findUnique({ where: { legacyGameId }, include });
  const target = result.webMatchId
    ? await db.match.findUnique({ where: { id: result.webMatchId }, include })
    : null;
  if (result.webMatchId && (!target || (linked && linked.id !== target.id))) {
    throw new BadRequestException('找不到关联的主站比赛，或赛果已关联其他场次。');
  }
  const candidates = target
    ? [target]
    : linked
      ? [linked]
      : await db.match.findMany({
          where: { seasonId, homeTeamId, awayTeamId, matchDate: kickoff, deletedAt: null },
          include,
          take: 2,
        });
  const existing = candidates[0];
  if (
    candidates.length > 1 ||
    (existing &&
      (existing.deletedAt ||
        existing.status === 'cancelled' ||
        existing.status === 'void' ||
        existing.seasonId !== seasonId ||
        existing.homeTeamId !== homeTeamId ||
        existing.awayTeamId !== awayTeamId ||
        (existing.legacyGameId?.startsWith('studio:') && existing.legacyGameId !== legacyGameId)))
  ) {
    throw new BadRequestException('赛果与现有比赛的关联有冲突，请先核对赛程。');
  }
  if (!existing && season.type === 'CUP') {
    throw new BadRequestException('杯赛请先在主站建好赛程，再在记分台选择对应场次。');
  }

  const outcome = resolveMatchOutcome(
    homeScore,
    awayScore,
    dto.homePenaltyScore,
    dto.awayPenaltyScore,
  );
  const data = {
    legacyGameId: existing?.legacyGameId ?? legacyGameId,
    seasonId,
    homeTeamId,
    awayTeamId,
    location,
    homeScore,
    awayScore,
    matchDate: target?.matchDate ?? kickoff,
    status: 'finished',
    homePenaltyScore: dto.homePenaltyScore ?? null,
    awayPenaltyScore: dto.awayPenaltyScore ?? null,
    winnerTeamId:
      outcome.winnerTeamType === 'home'
        ? homeTeamId
        : outcome.winnerTeamType === 'away'
          ? awayTeamId
          : null,
    decidedBy: outcome.decidedBy,
  };
  const digest = createHash('sha256')
    .update(result.file.buffer)
    .update(JSON.stringify([existing?.id, existing?.updatedAt]))
    .digest('hex');
  const records = { ...ImportParser.emptyCounts(), matches: 1, events: events.length };
  const warnings = [
    `${teams.find((team) => team.teamId === homeTeamId)?.teamName} ${homeScore} : ${awayScore} ${teams.find((team) => team.teamId === awayTeamId)?.teamName}，首发与替补共 ${lineups.length} 人。`,
  ];
  if (target) {
    warnings.push(
      `关联主站场次：${target.matchDate.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}，${target.location}。`,
    );
  }
  return {
    data,
    existing,
    events,
    lineups,
    preview: {
      digest,
      canImport: true,
      files: [{ name: result.file.originalname, type: 'season' as const, season: season.name }],
      records,
      create: existing ? ImportParser.emptyCounts() : records,
      update: existing ? records : ImportParser.emptyCounts(),
      warnings,
      errors: [],
    },
  };
}

export async function writeStudioResult(
  tx: Prisma.TransactionClient,
  result: Awaited<ReturnType<typeof inspectStudioResult>>,
) {
  const { data, existing, events, lineups } = result;
  const match = existing
    ? await tx.match.update({ where: { id: existing.id }, data })
    : await tx.match.create({ data });
  const writer = new MatchDataWriterService();
  await writer.replaceLineups(tx, match.id, data.homeTeamId, data.awayTeamId, lineups);
  await writer.replaceEvents(tx, match.id, events);
  await writer.replaceGoals(tx, match.id, events, undefined);
  const snapshot = existing && {
    ...ImportWriter.snapshotMatch(existing, existing.goals, existing.events),
    lineups: existing.lineups.map(({ matchId, playerId, teamType, lineupType }) => ({
      matchId,
      playerId,
      teamType,
      lineupType,
    })),
  };
  return { match, snapshot };
}
