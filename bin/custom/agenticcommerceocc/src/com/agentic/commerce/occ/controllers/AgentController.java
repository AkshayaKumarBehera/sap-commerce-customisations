package com.agentic.commerce.occ.controllers;

import static org.springframework.http.MediaType.APPLICATION_JSON_VALUE;

import com.agentic.commerce.audit.AgentActionRecord;
import com.agentic.commerce.audit.AgentAuditService;
import com.agentic.commerce.budget.AgentBudgetStatusService;
import com.agentic.commerce.budget.data.AgentBudgetData;
import com.agentic.commerce.budget.data.AgentCostCenterBudgetData;
import com.agentic.commerce.model.AgentActionAuditModel;
import com.agentic.commerce.occ.dto.AgentAuditResultWsDTO;
import com.agentic.commerce.occ.dto.AgentAuditWsDTO;
import com.agentic.commerce.occ.dto.AgentBudgetWsDTO;
import com.agentic.commerce.occ.dto.AgentBudgetsWsDTO;
import com.agentic.commerce.occ.dto.AgentCostCenterBudgetWsDTO;
import com.agentic.commerce.occ.dto.AgentCapabilitiesWsDTO;
import de.hybris.platform.commercefacades.user.UserFacade;
import de.hybris.platform.commerceservices.request.mapping.annotation.ApiVersion;
import de.hybris.platform.commercewebservicescommons.errors.exceptions.RequestParameterException;
import de.hybris.platform.servicelayer.config.ConfigurationService;
import de.hybris.platform.servicelayer.i18n.CommonI18NService;
import de.hybris.platform.site.BaseSiteService;
import de.hybris.platform.webservicescommons.cache.CacheControl;
import de.hybris.platform.webservicescommons.cache.CacheControlDirective;

import java.math.BigDecimal;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Date;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.stream.Collectors;

import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.security.access.annotation.Secured;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseBody;
import org.springframework.web.bind.annotation.ResponseStatus;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.tags.Tag;


/**
 * Endpoints for the agent service (DESIGN.md section 6.2): capabilities, the action audit and B2B budget status. Product summaries and
 * comparisons come from the standard OCC endpoints (GET /products/{code} with a narrow fields list, and the agent's
 * compare_products tool built on it), so this extension adds no product reads of its own.
 */
@Controller
@RequestMapping(value = "/{baseSiteId}/agent")
@ApiVersion("v2")
@Tag(name = "Agent")
public class AgentController
{
	@Resource(name = "userFacade")
	private UserFacade userFacade;
	@Resource(name = "baseSiteService")
	private BaseSiteService baseSiteService;
	@Resource(name = "commonI18NService")
	private CommonI18NService commonI18NService;
	@Resource(name = "configurationService")
	private ConfigurationService configurationService;
	@Resource(name = "agentAuditService")
	private AgentAuditService agentAuditService;
	/** From agenticcommerceb2b; absent where B2B isn't installed. */
	@Autowired(required = false)
	private AgentBudgetStatusService agentBudgetStatusService;

	@GetMapping(value = "/capabilities", produces = APPLICATION_JSON_VALUE)
	@ResponseBody
	@CacheControl(directive = CacheControlDirective.PRIVATE)
	@Operation(operationId = "getAgentCapabilities", summary = "Tools the agent may use for this site and user.", description = "The agent service reads this at session start. Signed-in shoppers get the voucher and saved-cart tools as well.")
	public AgentCapabilitiesWsDTO getCapabilities(@Parameter(description = "Base site identifier", required = true) @PathVariable final String baseSiteId)
	{
		final boolean signedIn = !userFacade.isAnonymousUser();
		final List<String> tools = new ArrayList<>(list("agenticcommerceocc.tools.anonymous"));
		if (signedIn)
		{
			tools.addAll(list("agenticcommerceocc.tools.signedin"));
		}
		final AgentCapabilitiesWsDTO dto = new AgentCapabilitiesWsDTO();
		dto.setSite(baseSiteService.getCurrentBaseSite().getUid());
		dto.setCurrency(commonI18NService.getCurrentCurrency().getIsocode());
		dto.setSignedIn(Boolean.valueOf(signedIn));
		dto.setTools(tools);
		dto.setMaxQtyPerLine(Integer.valueOf(configurationService.getConfiguration().getInt("agenticcommerceocc.maxQtyPerLine", 20)));
		dto.setMaxCartValue(Double.valueOf(configurationService.getConfiguration().getDouble("agenticcommerceocc.maxCartValue", 5000d)));
		return dto;
	}

	@PostMapping(value = "/audit", consumes = APPLICATION_JSON_VALUE, produces = APPLICATION_JSON_VALUE)
	@ResponseBody
	@ResponseStatus(HttpStatus.CREATED)
	@Secured("ROLE_TRUSTED_CLIENT")
	@Operation(operationId = "createAgentAudit", summary = "Record an agent action (trusted clients only).", description = "Stores an AgentActionAudit row. A repeated idempotency key returns the existing row instead of a new one.")
	public AgentAuditResultWsDTO audit(@Parameter(description = "Base site identifier", required = true) @PathVariable final String baseSiteId,
			@RequestBody final AgentAuditWsDTO body)
	{
		require(body.getSessionId(), "sessionId");
		require(body.getTool(), "tool");
		require(body.getTier(), "tier");
		if (!Set.of("READ", "WRITE", "COMMIT").contains(body.getTier().toUpperCase()))
		{
			throw new RequestParameterException("tier must be READ, WRITE or COMMIT", RequestParameterException.INVALID, "tier");
		}
		if (body.getChannel() != null && !Set.of("STOREFRONT", "MCP", "PROACTIVE").contains(body.getChannel().toUpperCase()))
		{
			throw new RequestParameterException("channel must be STOREFRONT, MCP or PROACTIVE", RequestParameterException.INVALID, "channel");
		}
		final AgentActionRecord record = new AgentActionRecord();
		record.setSessionId(StringUtils.left(body.getSessionId(), 255));
		record.setCustomerUid(body.getCustomerUid());
		record.setChannel(body.getChannel());
		record.setClientId(body.getClientId());
		record.setTool(StringUtils.left(body.getTool(), 255));
		record.setTier(body.getTier());
		record.setIdempotencyKey(StringUtils.left(body.getIdempotencyKey(), 255));
		record.setConfirmedByUser(Boolean.TRUE.equals(body.getConfirmedByUser()));
		record.setTargetCode(StringUtils.left(body.getTargetCode(), 255));
		record.setOutcome(StringUtils.left(body.getOutcome(), 255));
		record.setInput(body.getInput());
		record.setDetail(body.getDetail());

		final AgentActionAuditModel existing = StringUtils.isBlank(record.getIdempotencyKey()) ? null
				: agentAuditService.findByIdempotencyKey(record.getIdempotencyKey());
		final AgentActionAuditModel row = existing != null ? existing : agentAuditService.record(record);
		final AgentAuditResultWsDTO dto = new AgentAuditResultWsDTO();
		dto.setId(row.getPk().toString());
		dto.setDuplicate(Boolean.valueOf(existing != null));
		return dto;
	}

	@GetMapping(value = "/budgets", produces = APPLICATION_JSON_VALUE)
	@ResponseBody
	@Secured("ROLE_CUSTOMERGROUP")
	@CacheControl(directive = CacheControlDirective.NO_CACHE)
	@Operation(operationId = "getAgentBudgets", summary = "How much of each cost centre's budget is left, for the signed-in B2B user.", description = "Each active cost centre the user can see, with its current budgets, what's been booked against it in the budget period, and what's left: the figures the approval process compares an order against. Empty for users without a B2B unit.")
	public AgentBudgetsWsDTO getBudgets(@Parameter(description = "Base site identifier", required = true) @PathVariable final String baseSiteId)
	{
		final AgentBudgetsWsDTO dto = new AgentBudgetsWsDTO();
		final List<AgentCostCenterBudgetWsDTO> costCenters = new ArrayList<>();
		if (agentBudgetStatusService != null && !userFacade.isAnonymousUser())
		{
			for (final AgentCostCenterBudgetData c : agentBudgetStatusService.getBudgetStatusForCurrentUser())
			{
				final AgentCostCenterBudgetWsDTO w = new AgentCostCenterBudgetWsDTO();
				w.setCode(c.getCode());
				w.setName(c.getName());
				w.setCurrency(c.getCurrency());
				w.setBudget(number(c.getBudget()));
				w.setSpent(number(c.getSpent()));
				w.setRemaining(number(c.getRemaining()));
				w.setPeriodStart(day(c.getPeriodStart()));
				w.setPeriodEnd(day(c.getPeriodEnd()));
				final List<AgentBudgetWsDTO> budgets = new ArrayList<>();
				for (final AgentBudgetData b : c.getBudgets() == null ? List.<AgentBudgetData> of() : c.getBudgets())
				{
					final AgentBudgetWsDTO bw = new AgentBudgetWsDTO();
					bw.setCode(b.getCode());
					bw.setName(b.getName());
					bw.setAmount(number(b.getAmount()));
					bw.setStartDate(day(b.getStartDate()));
					bw.setEndDate(day(b.getEndDate()));
					budgets.add(bw);
				}
				w.setBudgets(budgets);
				costCenters.add(w);
			}
		}
		dto.setCostCenters(costCenters);
		return dto;
	}

	// -- helpers --------------------------------------------------------------------------------------------------

	private List<String> list(final String key)
	{
		return Arrays.stream(configurationService.getConfiguration().getString(key, "").split(",")).map(String::trim)
				.filter(StringUtils::isNotEmpty).collect(Collectors.toList());
	}

	private static Double number(final BigDecimal value)
	{
		return value == null ? null : Double.valueOf(value.doubleValue());
	}

	private static String day(final Date date)
	{
		// UTC, as the standard OCC endpoints report dates (the server's zone could shift a day).
		return date == null ? null : DateTimeFormatter.ISO_LOCAL_DATE.format(date.toInstant().atZone(ZoneOffset.UTC));
	}

	private static void require(final String value, final String name)
	{
		if (StringUtils.isBlank(value))
		{
			throw new RequestParameterException(name + " is required", RequestParameterException.MISSING, name);
		}
	}
}
