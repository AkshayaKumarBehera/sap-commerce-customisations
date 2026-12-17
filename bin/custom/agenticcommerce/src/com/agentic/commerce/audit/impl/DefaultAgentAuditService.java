package com.agentic.commerce.audit.impl;

import com.agentic.commerce.audit.AgentActionRecord;
import com.agentic.commerce.audit.AgentAuditService;
import com.agentic.commerce.enums.AgentChannel;
import com.agentic.commerce.enums.AgentRiskTier;
import com.agentic.commerce.model.AgentActionAuditModel;
import com.agentic.commerce.model.AgentSessionModel;
import de.hybris.platform.basecommerce.model.site.BaseSiteModel;
import de.hybris.platform.core.model.user.UserModel;
import de.hybris.platform.servicelayer.exceptions.UnknownIdentifierException;
import de.hybris.platform.servicelayer.model.ModelService;
import de.hybris.platform.servicelayer.search.FlexibleSearchQuery;
import de.hybris.platform.servicelayer.search.FlexibleSearchService;
import de.hybris.platform.servicelayer.user.UserService;
import de.hybris.platform.site.BaseSiteService;

import java.util.List;
import java.util.Locale;
import java.util.Map;

import org.apache.commons.lang3.StringUtils;


public class DefaultAgentAuditService implements AgentAuditService
{
	private static final int MAX_TEXT = 4000;

	private ModelService modelService;
	private FlexibleSearchService flexibleSearchService;
	private UserService userService;
	private BaseSiteService baseSiteService;

	@Override
	public AgentActionAuditModel record(final AgentActionRecord record)
	{
		if (StringUtils.isNotBlank(record.getIdempotencyKey()))
		{
			final AgentActionAuditModel existing = findByIdempotencyKey(record.getIdempotencyKey());
			if (existing != null)
			{
				return existing;
			}
		}
		final AgentActionAuditModel audit = modelService.create(AgentActionAuditModel.class);
		audit.setAgentSession(findOrCreateSession(record));
		audit.setTool(record.getTool());
		audit.setTier(AgentRiskTier.valueOf(record.getTier().toUpperCase(Locale.ROOT)));
		audit.setIdempotencyKey(StringUtils.trimToNull(record.getIdempotencyKey()));
		audit.setConfirmedByUser(Boolean.valueOf(record.isConfirmedByUser()));
		audit.setTargetCode(record.getTargetCode());
		audit.setOutcome(record.getOutcome());
		audit.setInput(StringUtils.abbreviate(record.getInput(), MAX_TEXT));
		audit.setDetail(StringUtils.abbreviate(record.getDetail(), MAX_TEXT));
		modelService.save(audit);
		return audit;
	}

	protected AgentSessionModel findOrCreateSession(final AgentActionRecord record)
	{
		final List<AgentSessionModel> found = flexibleSearchService.<AgentSessionModel> search(new FlexibleSearchQuery(
				"SELECT {pk} FROM {AgentSession} WHERE {sessionId} = ?id", Map.of("id", record.getSessionId()))).getResult();
		final AgentSessionModel session = found.isEmpty() ? modelService.create(AgentSessionModel.class) : found.get(0);
		boolean changed = found.isEmpty();
		if (found.isEmpty())
		{
			session.setSessionId(record.getSessionId());
			final BaseSiteModel site = baseSiteService.getCurrentBaseSite();
			session.setSite(site);
			session.setChannel(StringUtils.isBlank(record.getChannel()) ? AgentChannel.STOREFRONT
					: AgentChannel.valueOf(record.getChannel().toUpperCase(Locale.ROOT)));
			session.setClientId(record.getClientId());
		}
		// A guest conversation becomes the shopper's when they sign in.
		if (session.getUser() == null && StringUtils.isNotBlank(record.getCustomerUid()))
		{
			final UserModel user = userFor(record.getCustomerUid());
			if (user != null)
			{
				session.setUser(user);
				changed = true;
			}
		}
		if (changed)
		{
			modelService.save(session);
		}
		return session;
	}

	protected UserModel userFor(final String uid)
	{
		try
		{
			return userService.getUserForUID(uid);
		}
		catch (final UnknownIdentifierException e)
		{
			return null;
		}
	}

	@Override
	public AgentActionAuditModel findByIdempotencyKey(final String key)
	{
		final List<AgentActionAuditModel> found = flexibleSearchService.<AgentActionAuditModel> search(new FlexibleSearchQuery(
				"SELECT {pk} FROM {AgentActionAudit} WHERE {idempotencyKey} = ?key", Map.of("key", key))).getResult();
		return found.isEmpty() ? null : found.get(0);
	}

	public void setModelService(final ModelService modelService) { this.modelService = modelService; }
	public void setFlexibleSearchService(final FlexibleSearchService flexibleSearchService) { this.flexibleSearchService = flexibleSearchService; }
	public void setUserService(final UserService userService) { this.userService = userService; }
	public void setBaseSiteService(final BaseSiteService baseSiteService) { this.baseSiteService = baseSiteService; }
}
