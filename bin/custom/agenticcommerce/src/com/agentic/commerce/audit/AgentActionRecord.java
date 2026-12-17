package com.agentic.commerce.audit;

/** One agent action to audit, as sent by the agent service. */
public class AgentActionRecord
{
	private String sessionId;
	private String customerUid;
	private String channel;
	private String clientId;
	private String tool;
	private String tier;
	private String idempotencyKey;
	private boolean confirmedByUser;
	private String targetCode;
	private String outcome;
	private String input;
	private String detail;

	public String getSessionId() { return sessionId; }
	public void setSessionId(final String sessionId) { this.sessionId = sessionId; }
	public String getCustomerUid() { return customerUid; }
	public void setCustomerUid(final String customerUid) { this.customerUid = customerUid; }
	public String getChannel() { return channel; }
	public void setChannel(final String channel) { this.channel = channel; }
	public String getClientId() { return clientId; }
	public void setClientId(final String clientId) { this.clientId = clientId; }
	public String getTool() { return tool; }
	public void setTool(final String tool) { this.tool = tool; }
	public String getTier() { return tier; }
	public void setTier(final String tier) { this.tier = tier; }
	public String getIdempotencyKey() { return idempotencyKey; }
	public void setIdempotencyKey(final String idempotencyKey) { this.idempotencyKey = idempotencyKey; }
	public boolean isConfirmedByUser() { return confirmedByUser; }
	public void setConfirmedByUser(final boolean confirmedByUser) { this.confirmedByUser = confirmedByUser; }
	public String getTargetCode() { return targetCode; }
	public void setTargetCode(final String targetCode) { this.targetCode = targetCode; }
	public String getOutcome() { return outcome; }
	public void setOutcome(final String outcome) { this.outcome = outcome; }
	public String getInput() { return input; }
	public void setInput(final String input) { this.input = input; }
	public String getDetail() { return detail; }
	public void setDetail(final String detail) { this.detail = detail; }
}
